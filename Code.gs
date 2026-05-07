/**
 * People Signal Dashboard — Apps Script 백엔드 (직접 읽기 방식)
 *
 * 아키텍처:
 *   대시보드(index.html) → google.script.run.getAllData()
 *     → Apps Script가 원본 7개 시트를 read-only로 직접 읽음
 *     → 멤버별로 조립 후 JSON 반환
 *     → 5분 캐시 (CacheService)
 *
 * PSD_master는 노트 저장용으로만 유지 (notes 탭).
 *
 * 배포 절차 (회사 계정):
 * 1) script.google.com → 새 프로젝트 ("People Signal Dashboard")
 * 2) Code.gs + index.html 붙여넣기
 * 3) `initNotes` 한 번 실행 → notes/overrides 탭 생성
 * 4) `getAllData` 한 번 실행 → 권한 동의 (모든 원본 시트 읽기)
 * 5) 배포 → 웹 앱 (실행: 본인 / 액세스: bucketplace.net)
 */

/* ====== ACCESS CONTROL — HRBP 화이트리스트 ======
 * 새 HRBP 추가하려면 아래 배열에 한 줄 추가 후 저장 + 재배포.
 * 이메일은 회사 도메인(@bucketplace.net) 정확히 입력.
 */
const ALLOWED_HRBPS = [
  'sue.choi@bucketplace.net',
  'gina@bucketplace.net',
  'ji.kim@bucketplace.net',
  'jm.kim@bucketplace.net',
  'yj.lee@bucketplace.net',
  'jia.kwak@bucketplace.net',
  'sj.lee@bucketplace.net',
  'imkelly@bucketplace.net'
];

/* HRBP 비밀번호 — Apps Script Properties에 HRBP_PASSWORD 키로 저장 권장.
 * Properties 미설정 시 아래 fallback 사용 (배포 직후 Properties 세팅까지 임시).
 * 보안: 가능한 빨리 Properties로 옮기고 이 fallback 상수는 빈 문자열로 비워두세요. */
function getHrbpPassword_() {
  const fromProps = PropertiesService.getScriptProperties().getProperty('HRBP_PASSWORD');
  if (fromProps) return fromProps;
  return ''; // ← Properties 세팅 후 비워둘 것
}

const HRBP_DIRECTORY = {
  'sue.choi@bucketplace.net':  { slackId: 'U010P6T98RM', name: 'Sue',    aliases: ['sue', '수련'] },
  'gina@bucketplace.net':      { slackId: 'U018C95EAUR', name: 'Gina',   aliases: ['gina', '지나'] },
  'ji.kim@bucketplace.net':    { slackId: 'U07NH8K3F0S', name: 'Jayden', aliases: ['jayden', '제이든'] },
  'jia.kwak@bucketplace.net':  { slackId: 'U0A73RUFZ6D', name: 'Jia',    aliases: ['jia', '지아'] },
  'sj.lee@bucketplace.net':    { slackId: 'U77FY0B62',   name: 'Jay',    aliases: ['jay', '제이'] },
  'jm.kim@bucketplace.net':    { slackId: 'U02JWG8E5QF', name: 'Ren',    aliases: ['ren', '렌'] },
  'yj.lee@bucketplace.net':    { slackId: 'U01DCUBAKP0', name: 'Angie',  aliases: ['angie', '앤지'] },
  'imkelly@bucketplace.net':   { slackId: 'U01H82NJJBG', name: 'Kelly',  aliases: ['kelly', '켈리'] }
};

const HRBP_MENTION_INDEX = (function(){
  const idx = {};
  Object.keys(HRBP_DIRECTORY).forEach(email => {
    const h = HRBP_DIRECTORY[email];
    h.aliases.forEach(a => { idx[a.toLowerCase()] = { slackId: h.slackId, name: h.name, email: email }; });
  });
  return idx;
})();

const ORG_RESTRICTIONS = {
  'jm.kim@bucketplace.net': [
    'Engineering', 'O2O', 'Ceo Office', 'FBS', 'PR', 'Ads Division',
    'Legal & Compliance', 'Logistics', '서비스운영', '커뮤니케이션',
    '오늘의집시공', '정보보안', 'AML & Compliance'
  ],
  'yj.lee@bucketplace.net': ['Design', 'Content & Commerce'],
  'imkelly@bucketplace.net': ['Global Business', '오늘의집페이']
};

/* 직책 제외 목록 — 키=이메일, 값=숨길 직책 배열.
 * Ren·Angie는 본인 조직 데이터에서 MP(Manager Position?) 직책자 숨김 처리.
 * (MP는 리더급으로, 동료 평가/보상 데이터를 같은 시트에서 보지 않도록.) */
const POSITION_RESTRICTIONS = {
  'jm.kim@bucketplace.net': ['MP'],
  'yj.lee@bucketplace.net': ['MP']
};

/* 시트 ID는 Apps Script Properties에서 읽어옴 (코드 평문 노출 방지).
 * 미설정 시 fallback 빈 문자열 → 해당 데이터 로딩 자동 skip.
 * 세팅: Apps Script 편집기 → 톱니바퀴(프로젝트 설정) → 스크립트 속성 → 다음 키 추가:
 *   PSD_MASTER_ID, SHEET_PEOPLE_RAW_ID, SHEET_SURVEY_ID, SHEET_LEAVE_ID
 *   (peopleRaw 시트에는 raw / 평가이력 / 보상이력 / 스톡옵션이력 / 베스팅일정 탭이 모두 들어 있음) */
function getSheetId_(propKey) {
  return PropertiesService.getScriptProperties().getProperty(propKey) || '';
}

const CONFIG = {
  get PSD_MASTER_ID()   { return getSheetId_('PSD_MASTER_ID'); },
  get SOURCE_MEMBERS()  { return { id: getSheetId_('SHEET_PEOPLE_RAW_ID'), tab: 'raw' }; },
  get SOURCE_RATINGS()  { return { id: getSheetId_('SHEET_PEOPLE_RAW_ID'), tab: '평가이력' }; },
  get SOURCE_SURVEY()   { return { id: getSheetId_('SHEET_SURVEY_ID'),    tab: 'eNPS진단' }; },
  get SOURCE_COMP()     { return { id: getSheetId_('SHEET_PEOPLE_RAW_ID'), tab: '보상이력' }; },
  get SOURCE_STOCK()    { return { id: getSheetId_('SHEET_PEOPLE_RAW_ID'), tab: '스톡옵션이력' }; },
  get SOURCE_VEST()     { return { id: getSheetId_('SHEET_PEOPLE_RAW_ID'), tab: '베스팅일정' }; },
  get SOURCE_LEAVE()    { return { id: getSheetId_('SHEET_LEAVE_ID'),     tab: '' }; },
  SOURCE_MEETINGS:  { id: '', tab: '' }
};

const CACHE_TTL_SEC = 300;
const NOTE_CACHE_TTL_SEC = 60;
const TZ = 'Asia/Seoul';

/* ============================================================
   1. doGet
   ============================================================ */

function doGet(e) {
  return HtmlService.createHtmlOutputFromFile('index')
    .setTitle('People Signal Dashboard')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function getCurrentUserEmail() {
  try {
    const e = Session.getActiveUser().getEmail();
    return e ? String(e) : '';
  } catch (err) {
    Logger.log('getCurrentUserEmail 오류: ' + err);
    return '';
  }
}

function isAllowedHRBP_(email) {
  if (!email) return false;
  const lower = String(email).toLowerCase().trim();
  return ALLOWED_HRBPS.some(e => String(e).toLowerCase().trim() === lower);
}

function getUserAllowedOrgs_(email) {
  if (!email) return null;
  const lower = String(email).toLowerCase().trim();
  for (const key of Object.keys(ORG_RESTRICTIONS)) {
    if (String(key).toLowerCase().trim() === lower) {
      return ORG_RESTRICTIONS[key];
    }
  }
  return null;
}

function getUserExcludedPositions_(email) {
  if (!email) return [];
  const lower = String(email).toLowerCase().trim();
  for (const key of Object.keys(POSITION_RESTRICTIONS)) {
    if (String(key).toLowerCase().trim() === lower) {
      return POSITION_RESTRICTIONS[key];
    }
  }
  return [];
}

function applyOrgFilter_(data, email) {
  const allowedOrgs = getUserAllowedOrgs_(email);
  const excludedPositions = getUserExcludedPositions_(email);
  if ((!allowedOrgs || !allowedOrgs.length) && (!excludedPositions || !excludedPositions.length)) return data;

  let filteredMembers = data.members || [];
  if (allowedOrgs && allowedOrgs.length) {
    const orgSet = new Set(allowedOrgs.map(o => String(o).trim()));
    filteredMembers = filteredMembers.filter(m => orgSet.has(String(m.org1 || '').trim()));
  }
  if (excludedPositions && excludedPositions.length) {
    const posSet = new Set(excludedPositions.map(p => String(p).trim().toUpperCase()));
    filteredMembers = filteredMembers.filter(m => {
      const pos = String(m.position || '').trim().toUpperCase();
      return !posSet.has(pos);
    });
  }
  return Object.assign({}, data, { members: filteredMembers });
}

function verifyAccess(password) {
  const email = getCurrentUserEmail();
  const emailOk = isAllowedHRBP_(email);
  const pwOk = String(password || '') === getHrbpPassword_() && getHrbpPassword_() !== '';
  let reason = '';
  if (!emailOk) reason = 'email';
  else if (!pwOk) reason = 'password';
  return { ok: emailOk && pwOk, email: email, reason: reason };
}

/* ============================================================
   2. getAllData
   ============================================================ */

function getAllData() {
  const email = getCurrentUserEmail();
  if (!isAllowedHRBP_(email)) {
    throw new Error('접근 권한이 없습니다. HRBP 인증이 필요합니다.');
  }
  const cache = CacheService.getScriptCache();
  let fullData;
  const cached = cache.get('psd_all_v3');
  if (cached) {
    try { fullData = JSON.parse(cached); } catch (e) {}
  }
  if (!fullData) {
    fullData = loadAllFromSources();
    try { cache.put('psd_all_v3', JSON.stringify(fullData), CACHE_TTL_SEC); } catch (e) {}
  }
  return applyOrgFilter_(fullData, email);
}

function loadAllFromSources() {
  const members  = CONFIG.SOURCE_MEMBERS.id  ? loadMembers()  : [];
  const ratings  = CONFIG.SOURCE_RATINGS.id  ? loadRatings()  : {};
  const survey   = CONFIG.SOURCE_SURVEY.id   ? loadSurvey()   : {};
  const comp     = CONFIG.SOURCE_COMP.id     ? loadComp()     : {};
  const stock    = CONFIG.SOURCE_STOCK.id    ? loadStock()    : {};
  const leave    = CONFIG.SOURCE_LEAVE.id    ? loadLeave()    : {};
  const meetings = CONFIG.SOURCE_MEETINGS.id ? loadMeetings() : {};
  const overrides = loadOverrides();
  const manualSignals = loadManualSignals();

  const result = members.map(m => {
    const eId = m.empId;
    const myRatings = (ratings.byEmp && ratings.byEmp[eId]) || [];
    const mySurvey = (survey[eId]) || [];
    return {
      ...m,
      ratings: myRatings.reduce((acc, r) => { acc[r.year] = r.j; return acc; }, {}),
      eNPS:    mySurvey.filter(s => s.enps != null).map(s => ({ y: s.y, v: s.enps })),
      survey:  mySurvey,
      comp:    comp[eId]  || [],
      stock:   stock[eId] || { lastGrant: '', vestYears: 4, exercised: false },
      leave:   summarizeLeaveForMember(leave[eId], m.leaveDate),
      lastMeeting: meetings[eId] || '',
      grade:   computeGrade(myRatings) || m.grade || 'V',
      overrides: overrides[eId] || [],
      manualSignals: manualSignals[eId] || [],
      noteCount: 0
    };
  });

  return { members: result, snapshot: Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd') };
}

/* ============================================================
   3. 인재등급 매트릭스
   ============================================================ */

const LABEL_TO_GRADE_TIER = {
  'Significant':                                  'S',
  'Valued':                                       'V',
  'Growth Required':                              'GR',
  '탁월함':                                        'S',
  '매우우수함':                                    'V',
  '기대에부합함':                                  'V',
  '개선이필요함':                                  'GR',
  'E(Exemplary)':                                 'S',
  'HS(Highly Satisfactory)':                      'V',
  'S(Satisfactory)':                              'V',
  'NI(Needs Improvement)':                        'GR',
  'Strongly Needs Improvement':                   'GR',
  'Superb':                                       'S',
  'SEE(Strongly Exceeds Expections)':             'S',
  'SEE(Strongly Exceeds Expectations)':           'S',
  'EE(Exceed Expectations)':                      'V',
  'CME(Consistently Meets Expectations)':         'V',
  'Needs Improvement':                            'GR'
};
function normalizeGrade(label) {
  if (label == null || label === '') return null;
  return LABEL_TO_GRADE_TIER[String(label).trim()] || null;
}
const GRADE_MATRIX = {
  'S':  { 'S': 'S',  'V': 'S',  'GR': 'V'  },
  'V':  { 'S': 'S',  'V': 'V',  'GR': 'V'  },
  'GR': { 'S': 'V',  'V': 'GR', 'GR': 'GR' }
};
function gradeFromMatrix(jobContrib, cultureFit) {
  const j = normalizeGrade(jobContrib);
  const c = normalizeGrade(cultureFit);
  if (!j && !c) return null;
  if (!j) return c;
  if (!c) return j;
  return (GRADE_MATRIX[j] && GRADE_MATRIX[j][c]) || 'V';
}
function computeGrade(ratingRows) {
  if (!ratingRows || !ratingRows.length) return null;
  const latest = ratingRows.reduce((a, b) => (b.year > a.year ? b : a));
  return gradeFromMatrix(latest.j, latest.c);
}

/* ============================================================
   4. Loaders (members / ratings / leave / survey / comp / stock)
   ============================================================ */

function loadMembers() {
  const src = SpreadsheetApp.openById(CONFIG.SOURCE_MEMBERS.id).getSheetByName(CONFIG.SOURCE_MEMBERS.tab);
  if (!src) throw new Error('members 탭 없음');
  const values = src.getDataRange().getValues();
  if (values.length < 2) return [];

  const headers = values[0].map(h => String(h).trim());
  const I = idxMap(headers, [
    '사번','성명','조직(상위조직포함)','조직','조직장 성명','호봉','직군/직렬/직무',
    '입사일','그룹입사일','퇴사일','재직상태','나이(만)','성별','최종학력','사외경력','직책'
  ]);
  const today = new Date();
  const TEST_EMPS = ['ADMIN', 'COMPTEST'];
  const today0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const out = [];
  values.slice(1).forEach(row => {
    const empId = String(row[I['사번']] || '').trim();
    if (!empId) return;
    if (TEST_EMPS.indexOf(empId.toUpperCase()) >= 0) return;
    if (row[I['퇴사일']]) return;
    const _hireDate = parseDateCell(row[I['입사일']]);
    if (_hireDate && _hireDate.getTime() >= today0.getTime()) return;
    const path = String(row[I['조직(상위조직포함)']] || '').split(/[>\/›→]+/).map(s => s.trim()).filter(Boolean);
    const org1 = path.length >= 2 ? path[1] : (path[0] || '');
    const org2 = String(row[I['조직']] || '').trim();
    const extYears = parseTermToYears(row[I['사외경력']]);
    const groupHire = parseDateCell(row[I['그룹입사일']]) || parseDateCell(row[I['입사일']]);
    let intYears = 0;
    if (groupHire) intYears = (today - groupHire) / (365.25 * 24 * 3600 * 1000);
    const career = isFinite(extYears + intYears) ? Math.round((extYears + intYears) * 10) / 10 : 0;
    const hireDate = parseDateCell(row[I['입사일']]);
    const leaveDate = parseDateCell(row[I['퇴사일']]);

    out.push({
      empId,
      name:      String(row[I['성명']] || '').trim(),
      org1,
      org2,
      level:     String(row[I['호봉']] || '').trim(),
      jobFn:     String(row[I['직군/직렬/직무']] || '').trim(),
      position:  I['직책'] >= 0 ? String(row[I['직책']] || '').trim() : '',
      grade:     'V',
      hireDate:  hireDate  ? Utilities.formatDate(hireDate, TZ, 'yyyy-MM-dd')  : '',
      mgr:       String(row[I['조직장 성명']] || '').trim(),
      age:       Number(row[I['나이(만)']] || 0),
      gender:    String(row[I['성별']] || '').trim(),
      edu:       String(row[I['최종학력']] || '').trim(),
      career,
      status:    String(row[I['재직상태']] || '').trim(),
      leaveDate: leaveDate ? Utilities.formatDate(leaveDate, TZ, 'yyyy-MM-dd') : ''
    });
  });
  return out;
}

function loadRatings() {
  const src = SpreadsheetApp.openById(CONFIG.SOURCE_RATINGS.id).getSheetByName(CONFIG.SOURCE_RATINGS.tab);
  if (!src) throw new Error('ratings 탭 없음');
  const values = src.getDataRange().getValues();
  if (values.length < 2) return { byEmp: {} };
  const headers = values[0].map(h => String(h).trim());
  const I = idxMap(headers, ['사번','연도','직무기여','컬처핏']);

  const byEmp = {};
  values.slice(1).forEach(row => {
    const empId = String(row[I['사번']] || '').trim();
    const year = Number(row[I['연도']] || 0);
    if (!empId || !year) return;
    if (!byEmp[empId]) byEmp[empId] = [];
    byEmp[empId].push({
      year,
      j: String(row[I['직무기여']] || '').trim(),
      c: String(row[I['컬처핏']] || '').trim()
    });
  });
  return { byEmp };
}

function loadMeetings() { return {}; }

function loadLeave() {
  if (!CONFIG.SOURCE_LEAVE.id) return {};
  const ss = SpreadsheetApp.openById(CONFIG.SOURCE_LEAVE.id);
  const sheet = CONFIG.SOURCE_LEAVE.tab
    ? ss.getSheetByName(CONFIG.SOURCE_LEAVE.tab)
    : ss.getSheets()[0];
  if (!sheet) { Logger.log('휴가 시트 없음'); return {}; }
  const values = sheet.getDataRange().getValues();
  if (values.length < 2) return {};

  const rawHeaders = values[0].map(h => String(h).trim());
  const headers = rawHeaders.map(h => h.replace(/\s+/g, '').replace(/\(.*?\)/g, ''));
  Logger.log('📋 loadLeave 시트="' + sheet.getName() + '" / 행수=' + (values.length-1));
  const I = idxMapAny(headers, {
    empId:    ['사번', 'emp_id', '사원번호'],
    useDate:  ['근무일', '사용일', '사용일자', '발생일'],
    code:     ['근태코드', '휴가구분', '근태유형', '근태구분', '구분'],
    unit:     ['일/시간'],
    days:     ['일수/시간', '일수', '사용일수'],
    hours:    ['시간', '사용시간', '차감시간'],
    applyAt:  ['신청일', '신청일자', '신청일시'],
    modAt:    ['수정일시', '수정일', '갱신일시'],
    delFlag:  ['삭제여부']
  });
  const required = { empId: I.empId, useDate: I.useDate, code: I.code };
  const missing = Object.entries(required).filter(([, v]) => v < 0).map(([k]) => k);
  if (missing.length) {
    Logger.log('❌ loadLeave 필수컬럼 미발견: ' + missing.join(', '));
    return {};
  }

  const TARGET_CODES = ['연차', '반차', '반반차'];
  const isTarget = (code) => {
    const s = String(code || '').trim();
    return TARGET_CODES.some(t => s.indexOf(t) >= 0);
  };

  const rawByEmp = {};
  let skippedDel = 0, skippedCode = 0, processed = 0;
  values.slice(1).forEach(row => {
    if (I.delFlag >= 0) {
      const d = String(row[I.delFlag] || '').trim().toUpperCase();
      if (d === 'Y' || d === 'TRUE' || d === '1') { skippedDel++; return; }
    }
    const empId = String(row[I.empId] || '').trim();
    if (!empId) return;
    if (!isTarget(row[I.code])) { skippedCode++; return; }
    const useDate = parseDateCell(row[I.useDate]);
    if (!useDate) return;

    let days = 0;
    const unit = I.unit >= 0 ? String(row[I.unit] || '').trim() : '';
    if (I.days >= 0 && row[I.days] !== '' && row[I.days] != null) {
      const v = Number(row[I.days]) || 0;
      if (unit === '시간') {
        const h = Math.floor(v);
        const min = Math.round((v - h) * 100);
        days = (h + Math.min(min, 59) / 60) / 8;
      } else {
        days = v;
      }
    } else if (I.hours >= 0 && row[I.hours] !== '' && row[I.hours] != null) {
      const v = Number(row[I.hours]) || 0;
      days = v / 8;
    }
    if (days <= 0 || isNaN(days)) {
      const s = String(row[I.code] || '');
      if (s.indexOf('반반차') >= 0) days = 0.25;
      else if (s.indexOf('반차') >= 0) days = 0.5;
      else if (s.indexOf('연차') >= 0) days = 1;
      else return;
    }

    const applyDate = parseDateCell(I.applyAt >= 0 ? row[I.applyAt] : null)
                   || parseDateCell(I.modAt >= 0 ? row[I.modAt] : null);
    const leadDays = applyDate ? Math.max(0, daysDiff(applyDate, useDate)) : null;

    if (!rawByEmp[empId]) rawByEmp[empId] = [];
    rawByEmp[empId].push({ date: useDate, days: days, leadDays: leadDays });
    processed++;
  });
  Logger.log('🔍 loadLeave 처리: ' + processed + '건 / ' + skippedDel + ' del / ' + skippedCode + ' code외');

  return rawByEmp;
}

function daysDiff(from, to) {
  return Math.round((to.getTime() - from.getTime()) / 86400000);
}

function summarizeLeaveForMember(rawList, leaveDateStr) {
  if (!rawList || !rawList.length) return defaultLeave();
  const today = new Date();
  let anchor;
  let windowMonths;
  if (leaveDateStr) {
    const ld = new Date(leaveDateStr + 'T00:00:00');
    anchor = new Date(ld.getTime() - 15 * 86400000);
    windowMonths = 9;
  } else {
    anchor = today;
    windowMonths = 9;
  }
  const anchorY = anchor.getFullYear();
  const anchorM = anchor.getMonth();

  const buckets = Array.from({ length: windowMonths }, (_, m) => {
    const dt = new Date(anchorY, anchorM - m, 1);
    return { m: m, y: dt.getFullYear(), mo: dt.getMonth() + 1, days: 0, leadSum: 0, leadCnt: 0 };
  });

  rawList.forEach(r => {
    if (leaveDateStr && r.date.getTime() > anchor.getTime()) return;
    const dy = r.date.getFullYear();
    const dm = r.date.getMonth();
    const monthDiff = (anchorY - dy) * 12 + (anchorM - dm);
    if (monthDiff < 0 || monthDiff >= windowMonths) return;
    const b = buckets[monthDiff];
    b.days += r.days;
    if (r.leadDays != null) { b.leadSum += r.leadDays; b.leadCnt += 1; }
  });

  return buckets.map(b => ({
    m: b.m,
    y: b.y, mo: b.mo,
    days: Math.round(b.days * 100) / 100,
    leadAvg: b.leadCnt ? Math.round(b.leadSum / b.leadCnt) : 0
  }));
}

function loadSurvey() {
  const src = SpreadsheetApp.openById(CONFIG.SOURCE_SURVEY.id).getSheetByName(CONFIG.SOURCE_SURVEY.tab);
  if (!src) { Logger.log('eNPS진단 탭 없음'); return {}; }
  const values = src.getDataRange().getValues();
  if (values.length < 2) return {};
  const headers = values[0].map(h => String(h).trim());
  const I = idxMapAny(headers, {
    empId:        ['emp_id', '사번'],
    year:         ['진단일', '연도'],
    vision:       ['비전공유', '비전공감'],
    growth:       ['성장체감/자기효능', '성장체감'],
    recognition:  ['기여인정체감', '기여인정'],
    retention:    ['잔류의지'],
    enps:         ['eNPS']
  });
  const missing = Object.entries(I).filter(([, v]) => v < 0).map(([k]) => k);
  if (missing.length) Logger.log('⚠️ loadSurvey 미발견: ' + missing.join(', '));

  const byEmp = {};
  values.slice(1).forEach(row => {
    const empId = String(row[I.empId] || '').trim();
    const year = parseYearCell(row[I.year]);
    if (!empId || !year) return;
    const num = (idx) => {
      const v = row[idx];
      if (v === '' || v == null) return null;
      const n = Number(v);
      return isFinite(n) ? n : null;
    };
    if (!byEmp[empId]) byEmp[empId] = [];
    byEmp[empId].push({
      y: year,
      vision:      num(I.vision),
      growth:      num(I.growth),
      recognition: num(I.recognition),
      retention:   num(I.retention),
      enps:        num(I.enps)
    });
  });
  Object.keys(byEmp).forEach(k => byEmp[k].sort((a, b) => a.y - b.y));
  return byEmp;
}

function loadComp() {
  const src = SpreadsheetApp.openById(CONFIG.SOURCE_COMP.id).getSheetByName(CONFIG.SOURCE_COMP.tab);
  if (!src) { Logger.log('보상이력 탭 없음'); return {}; }
  const values = src.getDataRange().getValues();
  if (values.length < 2) return {};
  const headers = values[0].map(h => String(h).trim());

  const I = idxMapAny(headers, {
    사번:       ['사번'],
    연도:       ['연도'],
    적용일:     ['적용일/지급일', '적용일', '지급일'],
    보상유형:   ['보상 유형', '보상유형'],
    금액:       ['금액'],
    의무재직월: ['의무재직월']
  });
  const missing = Object.entries(I).filter(([, v]) => v < 0).map(([k]) => k);
  if (missing.length) Logger.log('⚠️ loadComp 미발견 컬럼: ' + missing.join(', '));

  const byEmpYear = {};
  values.slice(1).forEach(row => {
    const empId = String(row[I.사번] || '').trim();
    const year = Number(row[I.연도] || 0);
    if (!empId || !year) return;

    const t = String(row[I.보상유형] || '').trim();
    const amt = Number(row[I.금액] || 0);
    if (!isFinite(amt) || amt === 0) return;

    if (!byEmpYear[empId]) byEmpYear[empId] = {};
    if (!byEmpYear[empId][year]) byEmpYear[empId][year] = { y: year, abs: 0, bonus: [], _absDate: null };
    const cell = byEmpYear[empId][year];
    const applyDate = parseDateCell(row[I.적용일]);

    if (/Annual\s*Base|연봉|기본급|Base\s*Salary/i.test(t)) {
      if (!cell._absDate || (applyDate && applyDate > cell._absDate)) {
        cell.abs = amt;
        cell._absDate = applyDate;
      }
    } else if (/Signing|Retention|사이닝|리텐션/i.test(t)) {
      const months = Number(row[I.의무재직월] || 0) || 24;
      cell.bonus.push({
        t: /Retention|리텐션/i.test(t) ? 'Retention' : 'Signing',
        amt,
        start: applyDate ? Utilities.formatDate(applyDate, TZ, 'yyyy-MM-dd') : '',
        months
      });
    }
  });

  const out = {};
  Object.entries(byEmpYear).forEach(([empId, byY]) => {
    out[empId] = Object.values(byY)
      .map(({ y, abs, bonus }) => ({ y, abs, bonus }))
      .sort((a, b) => a.y - b.y);
  });
  return out;
}

function loadStock() {
  const stockSh = SpreadsheetApp.openById(CONFIG.SOURCE_STOCK.id).getSheetByName(CONFIG.SOURCE_STOCK.tab);
  if (!stockSh) { Logger.log('스톡옵션이력 탭 없음'); return {}; }
  const sValues = stockSh.getDataRange().getValues();
  if (sValues.length < 2) return {};
  const sHeaders = sValues[0].map(h => String(h).trim());
  const SI = idxMapAny(sHeaders, {
    사번:       ['사번'],
    부여일:     ['부여일'],
    부여코드:   ['부여코드'],
    베스팅연수: ['베스팅연수']
  });

  const grantsByEmpCode = {};
  sValues.slice(1).forEach(row => {
    const empId = String(row[SI.사번] || '').trim();
    const date = parseDateCell(row[SI.부여일]);
    if (!empId) return;
    const code = String(row[SI.부여코드] || '').trim();
    const vestYears = Number(row[SI.베스팅연수] || 4) || 4;
    if (!grantsByEmpCode[empId]) grantsByEmpCode[empId] = {};
    grantsByEmpCode[empId][code] = { date: date, code: code, vestYears: vestYears, tranches: [] };
  });

  if (CONFIG.SOURCE_VEST.id) {
    const vestSh = SpreadsheetApp.openById(CONFIG.SOURCE_VEST.id).getSheetByName(CONFIG.SOURCE_VEST.tab);
    if (vestSh) {
      const vValues = vestSh.getDataRange().getValues();
      if (vValues.length >= 2) {
        const vHeaders = vValues[0].map(h => String(h).trim());
        const VI = idxMapAny(vHeaders, {
          empId:    ['사번'],
          grantDate:['부여일'],
          vestDate: ['베스팅일', '베스팅일자'],
          shares:   ['행사 가능 주수', '행사가능주수', '주수'],
          exercised:['행사 여부', '행사여부'],
          code:     ['부여코드']
        });

        vValues.slice(1).forEach(row => {
          const empId = String(row[VI.empId] || '').trim();
          if (!empId) return;
          const code = String(row[VI.code] || '').trim();
          const sharesRaw = String(row[VI.shares] || '0').replace(/,/g, '').trim();
          const shares = Number(sharesRaw) || 0;
          if (shares <= 0) return;
          const vestDate = parseDateCell(row[VI.vestDate]);
          const exercised = isYes(row[VI.exercised]);

          if (!grantsByEmpCode[empId]) grantsByEmpCode[empId] = {};
          if (!grantsByEmpCode[empId][code]) {
            grantsByEmpCode[empId][code] = {
              date: parseDateCell(row[VI.grantDate]) || null,
              code: code,
              vestYears: 4,
              tranches: []
            };
          }
          grantsByEmpCode[empId][code].tranches.push({
            vestDate: vestDate ? Utilities.formatDate(vestDate, TZ, 'yyyy-MM-dd') : '',
            shares: shares,
            exercised: exercised
          });
        });
      }
    }
  }

  const todayStr = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  const out = {};
  Object.entries(grantsByEmpCode).forEach(([empId, byCode]) => {
    const grants = Object.values(byCode).map(g => {
      g.tranches.sort((a, b) => (a.vestDate || '').localeCompare(b.vestDate || ''));
      g.totalShares = g.tranches.reduce((s, t) => s + t.shares, 0);
      g.vestedShares = g.tranches
        .filter(t => t.vestDate && t.vestDate <= todayStr)
        .reduce((s, t) => s + t.shares, 0);
      g.exercisedShares = g.tranches
        .filter(t => t.exercised)
        .reduce((s, t) => s + t.shares, 0);
      g.dateStr = g.date ? Utilities.formatDate(g.date, TZ, 'yyyy-MM-dd') : '';
      return g;
    });
    grants.sort((a, b) => (a.dateStr || '').localeCompare(b.dateStr || ''));
    const last = grants[grants.length - 1];

    const totalShares = grants.reduce((s, g) => s + g.totalShares, 0);
    const vestedShares = grants.reduce((s, g) => s + g.vestedShares, 0);
    const exercisedShares = grants.reduce((s, g) => s + g.exercisedShares, 0);

    out[empId] = {
      lastGrant: last.dateStr || '',
      vestYears: last.vestYears || 4,
      exercised: last.tranches.some(t => t.exercised),
      totalShares: totalShares,
      vestedShares: vestedShares,
      exercisedShares: exercisedShares,
      grants: grants.map(g => ({
        date: g.dateStr,
        code: g.code,
        totalShares: g.totalShares,
        vestedShares: g.vestedShares,
        exercisedShares: g.exercisedShares,
        tranches: g.tranches
      }))
    };
  });
  return out;
}

/* ============================================================
   5. Notes (PSD_master.notes)
   ============================================================ */

function getAllNotes() {
  if (!isAllowedHRBP_(getCurrentUserEmail())) {
    throw new Error('접근 권한이 없습니다.');
  }
  const cache = CacheService.getScriptCache();
  const cached = cache.get('psd_notes_v2');
  if (cached) { try { return JSON.parse(cached); } catch (e) {} }

  const sh = ensureNotesSchema_();
  const values = sh.getDataRange().getValues();
  if (values.length < 2) return {};
  const headers = values[0].map(h => String(h).trim());
  const I = idxMapAny(headers, {
    empId:      ['사번'],
    memberName: ['대상자명'],
    datetime:   ['작성일시', '작성일'],
    author:     ['작성자'],
    text:       ['내용'],
    id:         ['노트ID']
  });

  const map = {};
  values.slice(1).forEach(row => {
    const empId = String(row[I.empId] || '').trim();
    const text = String(row[I.text] || '').trim();
    if (!empId || !text) return;
    if (!map[empId]) map[empId] = [];
    map[empId].push({
      id:         I.id >= 0 ? String(row[I.id] || '').trim() : '',
      memberName: I.memberName >= 0 ? String(row[I.memberName] || '').trim() : '',
      datetime:   toDateTimeStr(row[I.datetime]),
      author:     String(row[I.author] || '').trim(),
      text
    });
  });
  Object.keys(map).forEach(k => map[k].sort((a, b) => (b.datetime || '').localeCompare(a.datetime || '')));
  try { cache.put('psd_notes_v2', JSON.stringify(map), NOTE_CACHE_TTL_SEC); } catch (e) {}
  return map;
}

function parseMentionsFromNote_(text, authorEmail) {
  if (!text) return [];
  const re = /@([A-Za-z가-힣][A-Za-z가-힣0-9._]{0,30})/g;
  const seen = new Set();
  const out = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    const handle = (m[1] || '').toLowerCase();
    if (!handle) continue;
    const ent = HRBP_MENTION_INDEX[handle];
    if (!ent) continue;
    if (ent.email === authorEmail) continue;
    if (seen.has(ent.slackId)) continue;
    seen.add(ent.slackId);
    out.push(ent);
  }
  return out;
}

function notifySlackMention_(target, payload) {
  const token = PropertiesService.getScriptProperties().getProperty('SLACK_BOT_TOKEN');
  if (!token) {
    Logger.log('SLACK_BOT_TOKEN not set — skipping Slack DM');
    return { ok: false, reason: 'no_token' };
  }
  try {
    const body = {
      channel: target.slackId,
      text: `📝 People Signal Dashboard — ${payload.authorName}님이 ${payload.memberDisplay} 노트에서 멘션`,
      blocks: [
        {
          type: 'section',
          text: { type: 'mrkdwn', text: `*📝 ${payload.authorName}* 님이 *${payload.memberDisplay}* 노트에서 멘션했습니다.` }
        },
        {
          type: 'section',
          text: { type: 'mrkdwn', text: '> ' + (payload.noteText || '').substring(0, 500).replace(/\n/g, '\n> ') }
        },
        {
          type: 'context',
          elements: [{ type: 'mrkdwn', text: `📅 ${payload.datetime} · 사번 \`${payload.empId}\`` }]
        }
      ]
    };
    if (payload.deepLink) {
      body.blocks.push({
        type: 'actions',
        elements: [{
          type: 'button',
          text: { type: 'plain_text', text: '대시보드에서 열기' },
          url: payload.deepLink
        }]
      });
    }
    const resp = UrlFetchApp.fetch('https://slack.com/api/chat.postMessage', {
      method: 'post',
      contentType: 'application/json; charset=utf-8',
      headers: { Authorization: 'Bearer ' + token },
      payload: JSON.stringify(body),
      muteHttpExceptions: true
    });
    const json = JSON.parse(resp.getContentText());
    if (!json.ok) return { ok: false, error: json.error };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function saveNote(note) {
  if (!isAllowedHRBP_(getCurrentUserEmail())) {
    throw new Error('접근 권한이 없습니다.');
  }
  if (!note || !note.empId || !note.text) throw new Error('노트 내용이 비어있습니다.');

  const sh = ensureNotesSchema_();
  const author = Session.getActiveUser().getEmail() || 'HRBP';
  const datetime = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss');

  const lastCol = sh.getLastColumn();
  const headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim());
  const C = {};
  ['사번','대상자명','작성일시','작성자','내용','노트ID'].forEach(h => { C[h] = headers.indexOf(h) + 1; });

  if (note.id) {
    const lastRow = sh.getLastRow();
    if (lastRow < 2) throw new Error('수정할 노트를 찾을 수 없습니다.');
    if (C['노트ID'] < 1) throw new Error('notes 시트에 노트ID 컬럼이 없습니다.');
    const idColVals = sh.getRange(2, C['노트ID'], lastRow - 1, 1).getValues();
    let rowIdx = -1;
    for (let i = 0; i < idColVals.length; i++) {
      if (String(idColVals[i][0]).trim() === String(note.id).trim()) { rowIdx = i + 2; break; }
    }
    if (rowIdx < 0) throw new Error('수정할 노트를 찾을 수 없습니다 (id=' + note.id + ').');
    if (C['작성일시'] > 0) sh.getRange(rowIdx, C['작성일시']).setValue(datetime);
    if (C['작성자']  > 0) sh.getRange(rowIdx, C['작성자']).setValue(author);
    if (C['내용']    > 0) sh.getRange(rowIdx, C['내용']).setValue(note.text);
    if (C['대상자명'] > 0 && note.memberName) {
      const cur = sh.getRange(rowIdx, C['대상자명']).getValue();
      if (!cur) sh.getRange(rowIdx, C['대상자명']).setValue(note.memberName);
    }
    CacheService.getScriptCache().remove('psd_notes_v2');
    return { ok: true, id: note.id, datetime, author, text: note.text, action: 'update' };
  }

  const id = 'n_' + Utilities.formatDate(new Date(), TZ, 'yyyyMMddHHmmss')
    + '_' + Utilities.getUuid().substring(0, 6);
  const rowOut = headers.map(h => {
    switch (h) {
      case '사번':     return note.empId;
      case '대상자명': return note.memberName || '';
      case '작성일시': return datetime;
      case '작성자':   return author;
      case '내용':     return note.text;
      case '노트ID':   return id;
      default:         return '';
    }
  });
  sh.appendRow(rowOut);
  CacheService.getScriptCache().remove('psd_notes_v2');

  const mentions = parseMentionsFromNote_(note.text, author);
  if (mentions.length > 0) {
    const authorInfo = HRBP_DIRECTORY[author];
    const authorName = authorInfo ? authorInfo.name : (author.split('@')[0] || 'HRBP');
    const memberDisplay = note.memberName ? note.memberName + ' (' + note.empId + ')' : note.empId;
    const deepLink = 'https://script.google.com/a/macros/bucketplace.net/s/AKfycbzSx4XDIiswiXEbKyx9OtsOpE8_697VXojuIXA8j7YLFqu7zQdmUuTOaObPXawbA9RMNA/exec?empId=' + encodeURIComponent(note.empId);
    mentions.forEach(t => {
      notifySlackMention_(t, {
        authorName: authorName,
        memberDisplay: memberDisplay,
        noteText: note.text,
        datetime: datetime,
        empId: note.empId,
        deepLink: deepLink
      });
    });
  }

  return { ok: true, id, datetime, author, text: note.text, empId: note.empId, action: 'create',
           mentionedCount: mentions.length };
}

function deleteNote(id) {
  if (!isAllowedHRBP_(getCurrentUserEmail())) {
    throw new Error('접근 권한이 없습니다.');
  }
  if (!id) throw new Error('노트 id 필수');

  const sh = ensureNotesSchema_();
  const lastRow = sh.getLastRow();
  if (lastRow < 2) throw new Error('삭제할 노트를 찾을 수 없습니다.');
  const data = sh.getRange(2, 1, lastRow - 1, 6).getValues();
  let rowIdx = -1;
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][5]).trim() === String(id).trim()) { rowIdx = i + 2; break; }
  }
  if (rowIdx < 0) throw new Error('삭제할 노트를 찾을 수 없습니다 (id=' + id + ').');
  sh.deleteRow(rowIdx);
  CacheService.getScriptCache().remove('psd_notes_v2');
  return { ok: true, id, action: 'delete' };
}

function ensureNotesSchema_() {
  const ss = SpreadsheetApp.openById(CONFIG.PSD_MASTER_ID);
  let sh = ss.getSheetByName('notes');
  const expected = ['사번', '대상자명', '작성일시', '작성자', '내용', '노트ID'];
  if (!sh) {
    sh = ss.insertSheet('notes');
    sh.getRange(1, 1, 1, expected.length).setValues([expected])
      .setFontWeight('bold').setBackground('#f4f7f8').setFontColor('#6a737d');
    sh.setFrozenRows(1);
    return sh;
  }
  const lastCol = sh.getLastColumn();
  const firstRow = lastCol > 0
    ? sh.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim())
    : [];

  if (firstRow.length === 6 && expected.every((h, i) => firstRow[i] === h)) return sh;

  if (firstRow.length === 5
      && firstRow[0] === '사번'
      && (firstRow[1] === '작성일' || firstRow[1] === '작성일시')
      && firstRow[2] === '작성자'
      && firstRow[3] === '내용'
      && firstRow[4] === '노트ID') {
    sh.insertColumnAfter(1);
    sh.getRange(1, 2).setValue('대상자명');
    sh.getRange(1, 1, 1, 6)
      .setFontWeight('bold').setBackground('#f4f7f8').setFontColor('#6a737d');
    backfillMemberNames_(sh);
    sh.setFrozenRows(1);
    return sh;
  }

  if (firstRow.length === 4
      && firstRow[0] === '사번'
      && (firstRow[1] === '작성일' || firstRow[1] === '작성일시')
      && firstRow[2] === '작성자'
      && firstRow[3] === '내용') {
    sh.insertColumnAfter(1);
    sh.getRange(1, 2).setValue('대상자명');
    sh.getRange(1, 3).setValue('작성일시');
    sh.getRange(1, 6).setValue('노트ID');
    sh.getRange(1, 1, 1, 6)
      .setFontWeight('bold').setBackground('#f4f7f8').setFontColor('#6a737d');
    const lastRow = sh.getLastRow();
    if (lastRow >= 2) {
      const n = lastRow - 1;
      const ids = [];
      for (let i = 0; i < n; i++) {
        ids.push(['n_legacy_' + Utilities.getUuid().substring(0, 8)]);
      }
      sh.getRange(2, 6, n, 1).setValues(ids);
    }
    backfillMemberNames_(sh);
    sh.setFrozenRows(1);
    return sh;
  }

  return sh;
}

function backfillMemberNames_(sh) {
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return;
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const empCol = headers.indexOf('사번') + 1;
  const nameCol = headers.indexOf('대상자명') + 1;
  if (empCol < 1 || nameCol < 1) return;

  let nameMap = {};
  try {
    const src = SpreadsheetApp.openById(CONFIG.SOURCE_MEMBERS.id).getSheetByName(CONFIG.SOURCE_MEMBERS.tab);
    if (src) {
      const vals = src.getDataRange().getValues();
      const hs = vals[0].map(h => String(h).trim());
      const i_emp = hs.indexOf('사번'), i_name = hs.indexOf('성명');
      if (i_emp >= 0 && i_name >= 0) {
        vals.slice(1).forEach(r => {
          const k = String(r[i_emp] || '').trim();
          if (k) nameMap[k] = String(r[i_name] || '').trim();
        });
      }
    }
  } catch (e) {}

  const empRange = sh.getRange(2, empCol, lastRow - 1, 1).getValues();
  const nameRange = sh.getRange(2, nameCol, lastRow - 1, 1).getValues();
  let touched = 0;
  for (let i = 0; i < empRange.length; i++) {
    if (nameRange[i][0]) continue;
    const nm = nameMap[String(empRange[i][0]).trim()];
    if (nm) { nameRange[i][0] = nm; touched++; }
  }
  if (touched > 0) sh.getRange(2, nameCol, lastRow - 1, 1).setValues(nameRange);
}

/* ============================================================
   Override (Off direction — false positive 끄기)
   ============================================================ */

function saveContextOverride(payload) {
  if (!isAllowedHRBP_(getCurrentUserEmail())) {
    throw new Error('접근 권한이 없습니다.');
  }
  const empId = payload && payload.empId;
  const kind = payload && payload.kind;
  const signalLabel = (payload && payload.signalLabel) || kind;
  const reason = payload && payload.reason;
  const suppress = payload && payload.suppress !== false;
  if (!empId || !kind || !reason) throw new Error('empId, kind, reason 필수');

  const action = suppress ? 'KPI 제외' : '재추적';
  const noteText = '[시그널 맥락 - ' + action + '] ' + signalLabel + '\n' + reason;
  const noteRes = saveNote({ empId: empId, text: noteText });

  const overrideRes = overrideSignal(empId, kind, suppress, reason);

  return { ok: true, note: noteRes, override: overrideRes };
}

function overrideSignal(empId, signalKind, suppress, reason) {
  if (!isAllowedHRBP_(getCurrentUserEmail())) {
    throw new Error('접근 권한이 없습니다.');
  }
  if (!empId || !signalKind) throw new Error('empId, signalKind 필수');
  const sh = ensureOverridesSchema_();
  const author = Session.getActiveUser().getEmail() || 'HRBP';
  const datetime = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss');
  const sup = suppress === false ? 'N' : 'Y';
  sh.appendRow([empId, signalKind, sup, reason || '', datetime, author]);
  CacheService.getScriptCache().removeAll(['psd_all_v3', 'psd_overrides_v1']);
  return { ok: true, empId: empId, signalKind: signalKind, suppress: sup === 'Y', reason: reason, datetime: datetime, author: author };
}

function loadOverrides() {
  const cache = CacheService.getScriptCache();
  const cached = cache.get('psd_overrides_v1');
  if (cached) { try { return JSON.parse(cached); } catch (e) {} }

  const sh = ensureOverridesSchema_();
  const values = sh.getDataRange().getValues();
  if (values.length < 2) return {};
  const headers = values[0].map(h => String(h).trim());
  const I = idxMapAny(headers, {
    empId:    ['사번'],
    kind:     ['시그널'],
    suppress: ['KPI제외'],
    reason:   ['사유'],
    datetime: ['적용일시', '적용일'],
    author:   ['작성자']
  });

  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - 6);

  const latest = {};
  values.slice(1).forEach(row => {
    const empId = String(row[I.empId] || '').trim();
    const kind = String(row[I.kind] || '').trim();
    if (!empId || !kind) return;
    const dt = parseDateCell(row[I.datetime]);
    if (!dt) return;
    if (dt < cutoff) return;

    const key = empId + '' + kind;
    const cur = latest[key];
    if (!cur || dt > cur._dt) {
      latest[key] = {
        empId: empId,
        kind: kind,
        suppress: I.suppress >= 0 ? isYes(row[I.suppress]) : true,
        reason: String(row[I.reason] || '').trim(),
        datetime: Utilities.formatDate(dt, TZ, 'yyyy-MM-dd HH:mm:ss'),
        author: String(row[I.author] || '').trim(),
        _dt: dt
      };
    }
  });

  const byEmp = {};
  Object.values(latest).forEach(rec => {
    if (!byEmp[rec.empId]) byEmp[rec.empId] = [];
    byEmp[rec.empId].push({
      kind: rec.kind,
      suppress: rec.suppress,
      reason: rec.reason,
      datetime: rec.datetime,
      author: rec.author
    });
  });

  try { cache.put('psd_overrides_v1', JSON.stringify(byEmp), 60); } catch (e) {}
  return byEmp;
}

function ensureOverridesSchema_() {
  const ss = SpreadsheetApp.openById(CONFIG.PSD_MASTER_ID);
  let sh = ss.getSheetByName('overrides');
  const expected = ['사번', '시그널', 'KPI제외', '사유', '적용일시', '작성자'];
  if (!sh) {
    sh = ss.insertSheet('overrides');
    sh.getRange(1, 1, 1, expected.length).setValues([expected])
      .setFontWeight('bold').setBackground('#f4f7f8').setFontColor('#6a737d');
    sh.setFrozenRows(1);
    return sh;
  }
  const lastCol = sh.getLastColumn();
  const firstRow = lastCol > 0
    ? sh.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim())
    : [];

  if (firstRow.length === 6 && expected.every((h, i) => firstRow[i] === h)) return sh;

  if (firstRow.length === 5
      && firstRow[0] === '사번'
      && firstRow[1] === '시그널'
      && firstRow[2] === '사유'
      && (firstRow[3] === '적용일' || firstRow[3] === '적용일시')
      && firstRow[4] === '작성자') {
    sh.insertColumnBefore(3);
    sh.getRange(1, 3).setValue('KPI제외');
    sh.getRange(1, 5).setValue('적용일시');
    sh.getRange(1, 1, 1, 6)
      .setFontWeight('bold').setBackground('#f4f7f8').setFontColor('#6a737d');
    const lastRow = sh.getLastRow();
    if (lastRow >= 2) {
      const n = lastRow - 1;
      const ys = [];
      for (let i = 0; i < n; i++) ys.push(['Y']);
      sh.getRange(2, 3, n, 1).setValues(ys);
    }
    sh.setFrozenRows(1);
    return sh;
  }

  return sh;
}

/* ============================================================
   §11-A HRBP Watch (On direction — Manual Onset, false negative 보정)
   - PSD_master.manual_signals 시트
   - 기획안 v2 §11-A 운영 정의
   ============================================================ */

function ensureManualSignalsSchema_() {
  const ss = SpreadsheetApp.openById(CONFIG.PSD_MASTER_ID);
  let sh = ss.getSheetByName('manual_signals');
  const expected = ['사번', '대상자명', '카테고리', '사유', '리뷰시점', '등록일시', '등록자', '활성', '워치ID'];
  if (!sh) {
    sh = ss.insertSheet('manual_signals');
    sh.getRange(1, 1, 1, expected.length).setValues([expected])
      .setFontWeight('bold').setBackground('#f4f7f8').setFontColor('#6a737d');
    sh.setFrozenRows(1);
    return sh;
  }
  return sh;
}

function loadManualSignals() {
  const cache = CacheService.getScriptCache();
  const cached = cache.get('psd_manual_signals_v1');
  if (cached) { try { return JSON.parse(cached); } catch (e) {} }

  const sh = ensureManualSignalsSchema_();
  const values = sh.getDataRange().getValues();
  if (values.length < 2) return {};
  const headers = values[0].map(h => String(h).trim());
  const I = idxMapAny(headers, {
    empId:      ['사번'],
    memberName: ['대상자명'],
    category:   ['카테고리'],
    reason:     ['사유'],
    reviewAt:   ['리뷰시점'],
    datetime:   ['등록일시'],
    author:     ['등록자'],
    active:     ['활성'],
    id:         ['워치ID']
  });

  const byEmp = {};
  values.slice(1).forEach(row => {
    const empId = String(row[I.empId] || '').trim();
    if (!empId) return;
    if (I.active >= 0 && !isYes(row[I.active])) return;
    if (!byEmp[empId]) byEmp[empId] = [];
    byEmp[empId].push({
      id:       I.id >= 0 ? String(row[I.id] || '').trim() : '',
      memberName: I.memberName >= 0 ? String(row[I.memberName] || '').trim() : '',
      category: String(row[I.category] || '기타').trim(),
      reason:   String(row[I.reason] || '').trim(),
      reviewAt: toDateStr(row[I.reviewAt]),
      datetime: toDateTimeStr(row[I.datetime]),
      author:   String(row[I.author] || '').trim()
    });
  });
  Object.keys(byEmp).forEach(k => byEmp[k].sort((a, b) => (b.datetime || '').localeCompare(a.datetime || '')));
  try { cache.put('psd_manual_signals_v1', JSON.stringify(byEmp), 60); } catch (e) {}
  return byEmp;
}

function saveManualSignal(payload) {
  if (!isAllowedHRBP_(getCurrentUserEmail())) {
    throw new Error('접근 권한이 없습니다.');
  }
  const empId = payload && payload.empId;
  const reason = payload && payload.reason;
  if (!empId || !reason) throw new Error('empId, reason 필수');

  const sh = ensureManualSignalsSchema_();
  const author = Session.getActiveUser().getEmail() || 'HRBP';
  const datetime = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss');
  const id = 'w_' + Utilities.formatDate(new Date(), TZ, 'yyyyMMddHHmmss')
    + '_' + Utilities.getUuid().substring(0, 6);

  // 기본 리뷰시점: 3개월 후
  let reviewAt = payload.reviewAt || '';
  if (!reviewAt) {
    const r = new Date();
    r.setMonth(r.getMonth() + 3);
    reviewAt = Utilities.formatDate(r, TZ, 'yyyy-MM-dd');
  }

  sh.appendRow([
    empId,
    payload.memberName || '',
    payload.category || '기타',
    reason,
    reviewAt,
    datetime,
    author,
    'Y',
    id
  ]);
  CacheService.getScriptCache().removeAll(['psd_all_v3', 'psd_manual_signals_v1']);

  // 자동 노트 기록 (audit)
  const cat = payload.category || '기타';
  const noteText = '[HRBP Watch 등록 - ' + cat + ']\n' + reason + '\n리뷰시점: ' + reviewAt;
  let noteRes = null;
  try { noteRes = saveNote({ empId: empId, text: noteText, memberName: payload.memberName }); } catch (e) {}

  return { ok: true, id, datetime, author, reviewAt, watch: { id, category: cat, reason, reviewAt, datetime, author }, note: noteRes };
}

function deleteManualSignal(id) {
  if (!isAllowedHRBP_(getCurrentUserEmail())) {
    throw new Error('접근 권한이 없습니다.');
  }
  if (!id) throw new Error('id 필수');
  const sh = ensureManualSignalsSchema_();
  const lastRow = sh.getLastRow();
  if (lastRow < 2) throw new Error('삭제할 Watch 항목을 찾을 수 없습니다.');
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const idCol = headers.indexOf('워치ID') + 1;
  const activeCol = headers.indexOf('활성') + 1;
  if (idCol < 1) throw new Error('워치ID 컬럼 없음');

  const idVals = sh.getRange(2, idCol, lastRow - 1, 1).getValues();
  let rowIdx = -1;
  for (let i = 0; i < idVals.length; i++) {
    if (String(idVals[i][0]).trim() === String(id).trim()) { rowIdx = i + 2; break; }
  }
  if (rowIdx < 0) throw new Error('Watch 항목을 찾을 수 없습니다.');
  // soft delete (활성 = N)
  if (activeCol >= 1) sh.getRange(rowIdx, activeCol).setValue('N');
  CacheService.getScriptCache().removeAll(['psd_all_v3', 'psd_manual_signals_v1']);
  return { ok: true, id, action: 'delete' };
}

/* ============================================================
   6. Setup
   ============================================================ */

function initNotes() {
  const ss = SpreadsheetApp.openById(CONFIG.PSD_MASTER_ID);
  const tabs = [
    { name: 'notes',           headers: ['사번','대상자명','작성일시','작성자','내용','노트ID'] },
    { name: 'overrides',       headers: ['사번','시그널','KPI제외','사유','적용일시','작성자'] },
    { name: 'manual_signals',  headers: ['사번','대상자명','카테고리','사유','리뷰시점','등록일시','등록자','활성','워치ID'] }
  ];
  tabs.forEach(({ name, headers }) => {
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    const firstRow = sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0];
    const same = firstRow.length === headers.length && headers.every((h, i) => firstRow[i] === h);
    if (!same) {
      sh.clear({ contentsOnly: true });
      sh.getRange(1, 1, 1, headers.length).setValues([headers])
        .setFontWeight('bold').setBackground('#f4f7f8').setFontColor('#6a737d');
      sh.setFrozenRows(1);
    }
  });
  return '✅ notes / overrides / manual_signals 탭 준비 완료';
}

function cleanupMasterTabs() {
  const ss = SpreadsheetApp.openById(CONFIG.PSD_MASTER_ID);
  const keep = ['notes', 'overrides', 'manual_signals'];
  const removed = [];
  ss.getSheets().forEach(s => {
    if (!keep.includes(s.getName())) {
      try { ss.deleteSheet(s); removed.push(s.getName()); } catch (e) {}
    }
  });
  return `삭제: ${removed.join(', ') || '없음'}`;
}

/* ============================================================
   7. Debug
   ============================================================ */

function debugLoad() {
  const data = getAllData();
  Logger.log(`멤버 ${data.members.length}명`);
  Logger.log(JSON.stringify(data.members[0] || {}, null, 2).substring(0, 1500));

  const dist = {};
  data.members.forEach(m => { dist[m.grade] = (dist[m.grade] || 0) + 1; });
  Logger.log('인재등급 분포: ' + JSON.stringify(dist));
}

function clearAllCache() {
  CacheService.getScriptCache().removeAll(['psd_all_v3', 'psd_notes_v2', 'psd_overrides_v1', 'psd_manual_signals_v1']);
  return 'cache cleared';
}

/* ============================================================
   Utils
   ============================================================ */

function idxMap(headers, names) {
  const m = {};
  names.forEach(n => { m[n] = headers.indexOf(n); });
  return m;
}

function idxMapAny(headers, candidates) {
  const result = {};
  Object.entries(candidates).forEach(([key, names]) => {
    let found = -1;
    for (const n of names) {
      const idx = headers.indexOf(n);
      if (idx >= 0) { found = idx; break; }
    }
    result[key] = found;
  });
  return result;
}

function parseTermToYears(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number' && isFinite(v)) return v;
  const s = String(v).trim();
  const m = s.match(/(\d+)\s*년/);
  const m2 = s.match(/(\d+)\s*개월/);
  if (m || m2) return (m ? Number(m[1]) : 0) + (m2 ? Number(m2[1]) / 12 : 0);
  const n = Number(s);
  return isFinite(n) ? n : 0;
}

function parseYearCell(v) {
  if (v == null || v === '') return 0;
  if (v instanceof Date) return v.getFullYear();
  if (typeof v === 'number' && isFinite(v)) {
    if (v >= 1900 && v < 2100) return Math.floor(v);
    const d = parseDateCell(v);
    return d ? d.getFullYear() : 0;
  }
  const s = String(v).trim();
  const m = s.match(/(19|20)\d{2}/);
  return m ? Number(m[0]) : 0;
}

function parseDateCell(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  if (typeof v === 'number') {
    const epoch = new Date(Date.UTC(1899, 11, 30));
    return new Date(epoch.getTime() + v * 24 * 3600 * 1000);
  }
  const d = new Date(String(v));
  return isNaN(d.getTime()) ? null : d;
}

function toDateStr(v) {
  if (v == null || v === '') return '';
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
  return String(v).substring(0, 10);
}

function toDateTimeStr(v) {
  if (v == null || v === '') return '';
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd HH:mm:ss');
  return String(v).substring(0, 19);
}

function defaultLeave() {
  return Array.from({ length: 9 }, (_, m) => ({ m, days: 0, leadAvg: 0 }));
}

function isYes(v) {
  if (v == null) return false;
  const s = String(v).trim().toUpperCase();
  return s === 'Y' || s === 'YES' || s === 'TRUE' || s === '1' || s === '행사' || s === '완료';
}
