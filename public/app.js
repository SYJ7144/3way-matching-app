/* 웸반야마 지급검수 — 화면 로직
 *  #/            검수함 (접수한 모든 건, 처리 상태, 지급전표 CSV)
 *  #/case/{id}   건 상세 (원본 서류 · AI 판정 · 다음 업무 · 담당자 최종 처리)
 */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isNum = (v) => v !== null && v !== undefined && v !== '' && !isNaN(Number(v));
const won = (n) => (isNum(n) ? Number(n).toLocaleString('ko-KR') : '확인 불가');
const fmtTime = (iso) => { if (!iso) return ''; const d = new Date(iso); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

const S = { status: { api_ready: false }, cases: [], filter: 'all', q: '', selected: new Set(), detail: null, sig: '', files: [] };

/* ---------------- 사전 ---------------- */
const CODES = {
  MISSING_DOCUMENT: ['서류 누락', '발주서 · 입고 확인서 · 청구서 중 빠진 서류가 있거나 관계없는 문서가 섞였습니다. 빠진 서류를 받아 다시 검수하세요.'],
  AMBIGUOUS_PO_MATCH: ['발주번호 불일치', '입고서 · 청구서의 발주번호가 발주서와 다르거나 비어 있습니다. 원본의 발주번호를 확인하세요.'],
  UNREADABLE_VALUE: ['값 판독 불가', '흐리거나 잘려서 수량 · 단가 · 금액을 읽지 못했습니다. 원본 서류에서 직접 확인하세요.'],
  AMBIGUOUS_MATCH: ['품목 대응 불확실', '품번이 달라 같은 품목인지 확실하지 않습니다(대체품 가능성). 대체 승인 근거나 품번 대응표를 확인하세요.'],
  QTY_ADJUSTMENT_UNCLEAR: ['반품 · 차감 불명확', '0이나 음수 수량 줄이 어떻게 처리됐는지 확인하세요.'],
  CURRENCY_MISMATCH: ['통화 불일치', '서류마다 통화가 다릅니다. 적용 환율과 기준일을 확인하세요.'],
  UNIT_MISMATCH: ['단위 혼재', 'EA와 BOX처럼 단위가 섞였고 서류에 환산 기준이 없습니다. 공급사에 박스당 수량을 확인하세요.'],
  MISSING_INVOICE_DETAIL: ['청구 명세 없음', '청구서에 품목별 수량이 없습니다. 공급사에 품목 명세를 요청하세요.'],
  DUPLICATE_DOCUMENT_REVIEW: ['중복 청구 의심', '같은 발주로 청구서가 2건입니다. 분할 청구인지 확인하세요.'],
  OVER_BILLING: ['초과 청구', '청구 수량이 입고 수량보다 많습니다.'],
  OVER_DELIVERY: ['초과 입고', '입고 수량이 발주 수량보다 많습니다.'],
  PRICE_MISMATCH: ['단가 불일치', '청구 단가가 발주 단가와 다릅니다.'],
  WRONG_ITEM: ['발주 외 품목', '발주에 없는 품목이나 비용이 청구되었습니다.'],
  AMOUNT_MISMATCH: ['금액 계산 오류', '수량 × 단가와 금액이 맞지 않습니다.'],
  TAX_MISMATCH: ['세액 오류', '세액이 공급가액의 10%와 다릅니다.'],
  SUPPLIER_MISMATCH: ['공급사 불일치', '발주서와 청구서의 공급사가 다릅니다.'],
  NOTATION_DIFF: ['표기 차이', '품목명 · 단위 표기만 다르고 내용은 같습니다.'],
  SPLIT_DELIVERY: ['분할 입고', '입고가 2회 이상으로 나뉘었고, 합산하면 발주·청구와 일치합니다.'],
  PARTIAL_DELIVERY: ['부분 납품', '일부만 입고되었고 입고분만 청구되었습니다. 잔량은 다음 청구 대상입니다.'],
  PARTIAL_BILLING: ['부분 청구', '입고분 중 일부만 청구되었습니다.'],
};
const CHECKS = {
  po_number_present: '발주서 발주번호', po_lines_present: '발주서 품목', po_item_code_all: '발주서 품번',
  po_qty_all: '발주서 수량', po_price_all: '발주서 단가', gr_po_number_present: '입고서 발주번호',
  gr_lines_present: '입고서 품목', gr_qty_all: '입고서 수량', gr_receiver_confirmed: '입고서 인수 확인',
  inv_po_number_present: '청구서 발주번호', inv_lines_present: '청구서 품목', inv_qty_all: '청구서 수량',
  inv_price_all: '청구서 단가', inv_total_present: '청구서 합계', inv_tax_present: '청구서 세액',
  inv_biz_number_present: '청구서 사업자번호',
};
const STAGES = [
  ['서류 읽기', '스캔 · 사진도 글자로 읽음 (OCR)'],
  ['서류 나누기', '발주서 · 입고 확인서 · 청구서로 분류'],
  ['값 뽑기', '발주번호 · 품번 · 수량 · 단가 · 합계'],
  ['품목 짝짓기', '세 서류의 같은 품목을 한 줄로'],
  ['서류 완비성 검사', '빠진 서류 · 빈 값 확인'],
  ['품목 대조 계산', '수량 · 단가 · 금액 · 세액 · 통화 비교'],
  ['지급 판정', '승인 · 보류 · 검토필요'],
  ['후속 문서 작성', '전표 요약 · 정정 요청 · 확인 요청'],
];
const SHARE = [0.2, 0.09, 0.24, 0.07, 0.04, 0.12, 0.14, 0.1];
const DCLS = { 지급승인: 'ok', 지급보류: 'hold', 검토필요: 'review' };
const RUNNING = ['queued', 'uploading', 'running'];

/* ---------------- 공통 ---------------- */
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), 2600);
}
async function api(path, opts = {}) {
  const r = await fetch(path, opts);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(typeof body.detail === 'string' ? body.detail : `요청 실패 (${r.status})`);
  return body;
}
const post = (path, data) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data || {}) });
async function copy(text, label, cid) {
  try { await navigator.clipboard.writeText(text); toast(`${label}을(를) 복사했습니다`); }
  catch { window.prompt('아래 내용을 복사하세요', text); }
  if (cid) post(`/api/cases/${cid}/event`, { what: `${label} 복사` }).catch(() => {});
}
function workState(c) {
  if (RUNNING.includes(c.status)) return 'running';
  if (c.status === 'error') return 'error';
  if (c.review) return c.review.action === '지급 확정' ? '지급 승인' : '지급 보류';
  if (c.decision === '지급승인') return '지급 승인';
  if (c.decision === '지급보류') return '지급 보류';
  return 'todo';
}
function stateBadge(c) {
  const w = workState(c);
  if (w === 'running') {
    const p = progressOf(c);
    return `<span class="st run"><span class="spin"></span>${c.status === 'queued' ? '대기 중' : c.status === 'uploading' ? '서류 올리는 중' : `AI 검수 중 <span class="minibar"><i style="width:${Math.round(p.frac * 100)}%"></i></span>`}</span>`;
  }
  if (w === 'error') return '<span class="st err">⚠ 오류 · 다시 검수 필요</span>';
  if (w === 'todo') return '<span class="st todo">● 담당자 확인 대기</span>';
  const tag = c.review ? (c.review.override ? ' (담당자 변경)' : ' (확정)') : '';
  return w === '지급 승인' ? `<span class="st done">✓ 지급 승인${tag}</span>` : `<span class="st held">⏸ 지급 보류${tag}</span>`;
}
function avgElapsed() {
  const done = S.cases.filter((c) => c.elapsed);
  return done.length ? done.reduce((a, c) => a + c.elapsed, 0) / done.length : 45;
}
function progressOf(c) {
  const sec = c.run_started ? Math.max(0, (c.server_now || Date.now() / 1000) - c.run_started) + (Date.now() - (c._fetched || Date.now())) / 1000 : 0;
  const est = Math.max(20, avgElapsed());
  let acc = 0, stage = 0;
  for (; stage < STAGES.length - 1; stage++) { acc += SHARE[stage] * est; if (sec < acc) break; }
  return { sec, stage: c.status === 'running' ? Math.min(stage, STAGES.length - 1) : -1, frac: Math.min(0.95, sec / est), est };
}

/* ---------------- 시작 · 라우팅 ---------------- */
async function init() {
  $('#upload-btn').onclick = openUpload;
  $('#empty-upload').onclick = openUpload;
  $('#rules-btn').onclick = () => $('#rules').showModal();
  $('#flow').innerHTML = STAGES.map(([n, d], i) => `<div><b>${i + 1}. ${n}</b>${d}</div>`).join('');
  $$('#filters .chip').forEach((b) => b.onclick = () => { S.filter = b.dataset.f; renderInbox(); });
  $('#search').oninput = (e) => { S.q = e.target.value; renderInbox(); };
  $('#check-all').onchange = (e) => { visibleCases().forEach((c) => e.target.checked ? S.selected.add(c.id) : S.selected.delete(c.id)); renderInbox(); };
  $('#bulk-csv').onclick = () => downloadCsv([...S.selected]);
  $('#bulk-del').onclick = bulkDelete;
  $('#bulk-rerun').onclick = bulkRerun;
  setupUpload();
  window.addEventListener('hashchange', route);
  await refreshStatus();
  await refreshCases();
  route();
  setInterval(tick, 2000);
}
async function refreshStatus() {
  try {
    S.status = await api('/api/status');
    if (!S.status.storage_ready) S.status.api_ready = false;
    const pill = $('#api-pill');
    pill.textContent = S.status.api_ready ? `AI 연결됨 · 워크플로우 설정 #${S.status.config_id}` : !S.status.storage_ready ? '저장소 연결 안 됨' : 'AI 연결 안 됨';
    pill.className = 'pill ' + (S.status.api_ready ? 'on' : 'off');
    $('#api-banner').classList.toggle('hidden', S.status.api_ready);
    $('#api-banner').innerHTML = !S.status.storage_ready
      ? '저장소(Supabase)가 설정되지 않았습니다. 관리자가 Vercel 환경변수에 <code>SUPABASE_URL</code>과 <code>SUPABASE_SERVICE_ROLE_KEY</code>를 넣고 다시 배포해야 합니다.'
      : 'AI 검수를 쓰려면 관리자가 Vercel 환경변수에 <code>UPSTAGE_API_KEY</code>를 넣고 다시 배포해야 합니다. 지금은 지난 검수 결과만 볼 수 있습니다.';
    $('#upload-btn').disabled = !S.status.api_ready;
    $('#empty-upload').disabled = !S.status.api_ready;
  } catch { $('#api-pill').textContent = '서버 연결 끊김'; $('#api-pill').className = 'pill off'; }
}
async function refreshCases() {
  const list = await api('/api/cases');
  const t = Date.now();
  list.forEach((c) => c._fetched = t);
  S.cases = list;
}
function route() {
  const m = location.hash.match(/^#\/case\/([\w-]+)/);
  $('#view-inbox').classList.toggle('hidden', !!m);
  $('#view-case').classList.toggle('hidden', !m);
  if (m) { S.sig = ''; loadCase(m[1]); } else { S.detail = null; renderInbox(); }
  window.scrollTo(0, 0);
}
// 서버리스(Vercel)에는 백그라운드 작업자가 없어서, 화면이 열려 있는 동안 주기적으로 진행을 요청한다.
// 한 탭에서 한 번에 하나만 보내고, 여러 탭이 동시에 불러도 서버가 같은 건을 두 번 처리하지 않는다.
let advancing = false;
function kick(force) {
  if (advancing || !S.status.api_ready) return;
  if (!force && !S.cases.some((c) => RUNNING.includes(c.status))) return;
  advancing = true;
  api('/api/advance', { method: 'POST' }).catch(() => {}).finally(() => { advancing = false; });
}
async function tick() {
  try {
    await refreshCases();
    kick();
    if (S.detail) {
      const s = S.cases.find((c) => c.id === S.detail.id);
      if (s && (RUNNING.includes(S.detail.status) || s.status !== S.detail.status)) await loadCase(S.detail.id, true);
    } else renderInbox();
  } catch { /* 서버가 잠시 꺼져도 다음 주기에 다시 */ }
}

/* ---------------- 검수함 ---------------- */
// 검색용 정규화: 맥 파일명(NFD) 한글을 NFC로 맞추고, 대소문자·공백·_·-·. 차이는 무시
function norm(v) { return String(v || '').normalize('NFC').toLowerCase().replace(/[\s_\-.·]/g, ''); }
function stateText(c) { const w = workState(c); return w === 'todo' ? '담당자 확인 대기 검토필요' : w === 'running' ? '검수 중' : w === 'error' ? '오류' : w; }
function visibleCases() {
  return S.cases.filter((c) => {
    const w = workState(c);
    if (S.filter !== 'all' && w !== S.filter) return false;
    const words = String(S.q || '').normalize('NFC').toLowerCase().split(/\s+/).map(norm).filter(Boolean);
    if (!words.length) return true;
    const hay = norm([c.id, c.po_number, c.title, c.decision, c.exception_type, c.pay_date,
      ...(c.reason_codes || []).flatMap((k) => [k, CODES[k]?.[0] || '']), stateText(c)].join(' '));
    return words.every((w) => hay.includes(w));
  });
}
function renderInbox() {
  const cs = S.cases;
  const by = (w) => cs.filter((c) => workState(c) === w);
  const todo = by('todo'), conf = by('지급 승인'), held = by('지급 보류'), run = by('running');
  const sumAmt = (arr) => arr.reduce((a, c) => a + (c.amount?.total || 0), 0);
  const items = cs.reduce((a, c) => a + (c.item_count || 0), 0);
  const avg = cs.filter((c) => c.elapsed).length ? avgElapsed() : null;
  $('#kpis').innerHTML = `
    <div class="kpi"><div class="k">접수</div><div class="v">${cs.length}건</div><div class="s">${run.length ? `검수 중 ${run.length}건` : '검수 중인 건 없음'}</div></div>
    <div class="kpi ${todo.length ? 'attn' : ''}"><div class="k">담당자 확인 대기</div><div class="v">${todo.length}건</div><div class="s">${todo.length ? 'AI가 판단을 넘긴 검토필요 건' : '확인할 건 없음'}</div></div>
    <div class="kpi"><div class="k">지급 승인</div><div class="v">${conf.length}건</div><div class="s">${won(sumAmt(conf))}원 지급 대상</div></div>
    <div class="kpi"><div class="k">지급 보류</div><div class="v">${held.length}건</div><div class="s">${won(sumAmt(held))}원 보류</div></div>
    <div class="kpi"><div class="k">AI 대조</div><div class="v">${avg ? Math.round(avg) + '초' : '-'}<span style="font-size:13px;font-weight:600"> /건</span></div><div class="s">품목 ${items}줄 × 서류 3종 자동 대조</div></div>`;
  const counts = { all: cs.length, todo: todo.length, running: run.length, '지급 승인': conf.length, '지급 보류': held.length, error: by('error').length };
  $$('#filters .chip').forEach((b) => { b.classList.toggle('active', b.dataset.f === S.filter); b.innerHTML = `${b.textContent.replace(/\s*\d+$/, '')}<span class="n">${counts[b.dataset.f] ?? ''}</span>`; });

  const vis = visibleCases();
  $('#empty').classList.toggle('hidden', cs.length > 0);
  $('table.list').classList.toggle('hidden', cs.length === 0);
  $('#list-body').innerHTML = vis.map((c) => `
    <tr data-id="${c.id}">
      <td class="cb" onclick="event.stopPropagation()"><input type="checkbox" data-sel="${c.id}" ${S.selected.has(c.id) ? 'checked' : ''}></td>
      <td><b>${c.id}</b><div class="sub">${fmtTime(c.created_at)}</div></td>
      <td><div class="fname" title="${esc(c.title)}">${esc(c.title)}</div><div class="sub">파일 ${c.file_count || 0}개</div></td>
      <td>${esc(c.po_number || '')}</td>
      <td>${c.decision ? `<span class="dbadge ${DCLS[c.decision]}">${c.decision}</span>` : ''}</td>
      <td>${esc((c.reason_codes || []).map((k) => CODES[k]?.[0] || k).join(', ') || (c.decision ? c.exception_type : ''))}</td>
      <td class="num">${c.decision ? won(c.amount?.total) + '원' : ''}</td>
      <td>${esc(c.pay_date || '')}</td>
      <td>${stateBadge(c)}</td>
    </tr>`).join('') || `<tr><td colspan="9" class="muted" style="text-align:center;padding:24px">조건에 맞는 건이 없습니다</td></tr>`;
  $$('#list-body tr[data-id]').forEach((tr) => tr.onclick = () => location.hash = `#/case/${tr.dataset.id}`);
  $$('#list-body [data-sel]').forEach((cb) => cb.onchange = () => { cb.checked ? S.selected.add(cb.dataset.sel) : S.selected.delete(cb.dataset.sel); renderBulk(); });
  [...S.selected].forEach((id) => { if (!cs.find((c) => c.id === id)) S.selected.delete(id); });
  renderBulk();
}
function renderBulk() {
  $('#bulk').classList.toggle('hidden', S.selected.size === 0);
  $('#bulk-count').textContent = `${S.selected.size}건 선택`;
}
function downloadCsv(ids) {
  if (!ids.length) return;
  location.href = `/api/export/vouchers.csv?ids=${ids.join(',')}`;
  ids.forEach((id) => post(`/api/cases/${id}/event`, { what: '지급전표 CSV 내려받기' }).catch(() => {}));
}
async function bulkDelete() {
  const ids = [...S.selected];
  if (!confirm(`${ids.length}건을 삭제할까요? 올린 서류와 검수 결과가 모두 지워집니다.`)) return;
  for (const id of ids) { try { await api(`/api/cases/${id}`, { method: 'DELETE' }); S.selected.delete(id); } catch (e) { toast(`${id}: ${e.message}`); } }
  await refreshCases(); renderInbox();
}
async function bulkRerun() {
  const picked = S.cases.filter((c) => S.selected.has(c.id));
  const ids = picked.filter((c) => !RUNNING.includes(c.status)).map((c) => c.id);
  const busy = picked.length - ids.length;
  if (!ids.length) return toast('선택한 건이 모두 이미 검수 중입니다');
  if (!confirm(`${ids.length}건을 같은 서류로 다시 검수할까요?${busy ? ` (검수 중인 ${busy}건은 건너뜁니다)` : ''}\n지금 판정과 담당자 처리는 이전 판정으로 옮겨지고, 3건씩 차례로 검수합니다.`)) return;
  const btn = $('#bulk-rerun'); btn.disabled = true;
  let ok = 0;
  try {
    for (const id of ids) {
      try { await post(`/api/cases/${id}/rerun`, { reason: '검수함에서 여러 건 다시 검수' }); S.selected.delete(id); ok++; }
      catch (e) { toast(`${id}: ${e.message}`); }
    }
  } finally { btn.disabled = false; }
  if (ok) toast(`${ok}건 다시 검수를 시작했습니다${ok < ids.length ? ` · ${ids.length - ok}건 실패` : ''}`);
  S.sig = ''; await refreshCases(); renderInbox(); kick(true);
}

/* ---------------- 서류 올리기 ---------------- */
const OK_EXT = ['pdf', 'jpg', 'jpeg', 'png', 'tif', 'tiff', 'heic', 'docx', 'xlsx', 'hwp', 'hwpx'];
const ext = (n) => n.split('.').pop().toLowerCase();
function openUpload(replaceFor) {
  if (!S.status.api_ready) { toast('AI 연결이 안 되어 있어 검수할 수 없습니다'); return; }
  S.files = []; S.replaceFor = typeof replaceFor === 'string' ? replaceFor : null;
  $('#upload .dlg-head b').textContent = S.replaceFor ? `${S.replaceFor} · 서류 바꿔 다시 검수` : '서류 올리기';
  $('#upload-msg').textContent = '';
  renderFiles(); $('#upload').showModal();
}
function setupUpload() {
  const drop = $('#drop'), input = $('#file-input');
  input.onchange = () => { addFiles(input.files); input.value = ''; };
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('dragover'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('dragover'); }));
  drop.addEventListener('drop', (e) => addFiles(e.dataTransfer.files));
  $('#upload-go').onclick = (e) => { e.preventDefault(); startUpload(); };
}
function addFiles(list) {
  for (const f of list) {
    const bad = !OK_EXT.includes(ext(f.name)) ? '받을 수 없는 형식' : f.size > 30 * 1024 * 1024 ? '30MB 초과' : f.size === 0 ? '빈 파일' : '';
    const item = { f, bad };
    S.files.push(item);
    if (!bad && ext(f.name) === 'pdf') f.slice(0, 4).text().then((t) => { if (t !== '%PDF') { item.bad = 'PDF가 아니거나 손상됨'; renderFiles(); } }).catch(() => {});
  }
  S.files.sort((a, b) => a.f.name.localeCompare(b.f.name, 'ko', { numeric: true }));
  const n = S.files.length;
  // 기본값: 2~4개면 한 거래(서류가 나뉜 경우), 그보다 많으면 파일마다 따로
  $$('input[name=group]').forEach((r) => r.checked = r.value === (n > 4 ? 'each' : 'one'));
  renderFiles();
}
function renderFiles() {
  $('#file-list').innerHTML = S.files.map(({ f, bad }, i) => `<li>
    <span class="nm" title="${esc(f.name)}">${i + 1}. ${esc(f.name)}</span>
    <span class="muted">${(f.size / 1024 / 1024).toFixed(1)}MB</span>${bad ? `<span class="bad">${bad}</span>` : ''}
    <button type="button" class="ghost" data-up="${i}" ${i === 0 ? 'disabled' : ''} aria-label="위로">↑</button>
    <button type="button" class="ghost" data-rm="${i}" aria-label="빼기">✕</button></li>`).join('');
  $$('[data-up]').forEach((b) => b.onclick = () => { const i = +b.dataset.up; [S.files[i - 1], S.files[i]] = [S.files[i], S.files[i - 1]]; renderFiles(); });
  $$('[data-rm]').forEach((b) => b.onclick = () => { S.files.splice(+b.dataset.rm, 1); renderFiles(); });
  $('#group-opt').classList.toggle('hidden', S.files.length < 2 || !!S.replaceFor);
  const bad = S.files.some((x) => x.bad);
  $('#upload-go').disabled = !S.files.length || bad;
  $('#upload-msg').textContent = bad ? '빨간 표시가 있는 파일을 빼 주세요.' : '';
}
async function mergeToPdf(files) {
  const { PDFDocument } = window.PDFLib;
  const out = await PDFDocument.create();
  for (const f of files) {
    const bytes = new Uint8Array(await f.arrayBuffer());
    const e = ext(f.name);
    if (e === 'pdf') {
      const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
      (await out.copyPages(src, src.getPageIndices())).forEach((p) => out.addPage(p));
    } else {
      const img = e === 'png' ? await out.embedPng(bytes) : await out.embedJpg(bytes);
      const scale = Math.min(1, 595 / img.width, 842 / img.height);
      const w = img.width * scale, h = img.height * scale;
      out.addPage([w, h]).drawImage(img, { x: 0, y: 0, width: w, height: h });
    }
  }
  return new Blob([await out.save()], { type: 'application/pdf' });
}
async function createCase(title, parts, replaceId) {
  let id = replaceId;
  if (!id) id = (await post('/api/cases', { title })).id;
  for (let i = 0; i < parts.length; i++) {
    const { blob, name } = parts[i];
    const rep = replaceId && i === 0 ? '&replace=1' : '';
    const slot = await api(`/api/cases/${id}/files?name=${encodeURIComponent(name)}&size=${blob.size}${rep}`, { method: 'POST' });
    const up = await fetch(slot.upload_url, { method: 'PUT', body: blob, headers: { 'Content-Type': slot.content_type, 'x-upsert': 'true' } });
    if (!up.ok) throw new Error(`${name}: 서류 저장 실패 (${up.status})`);
  }
  await post(`/api/cases/${id}/${replaceId ? 'rerun' : 'submit'}`, replaceId ? { reason: `서류 교체: ${parts.map((p) => p.name).join(', ')}` } : {});
  return id;
}
async function startUpload() {
  const files = S.files.map((x) => x.f);
  if (!files.length) return;
  const group = S.replaceFor || files.length === 1 ? 'one' : $('input[name=group]:checked').value;
  const btn = $('#upload-go'); btn.disabled = true; btn.textContent = '올리는 중…';
  try {
    const ids = [];
    if (group === 'each') {
      for (const [k, f] of files.entries()) { $('#upload-msg').textContent = `올리는 중 ${k + 1}/${files.length}`; ids.push(await createCase(f.name, [{ blob: f, name: f.name }])); }
    } else {
      let parts = files.map((f) => ({ blob: f, name: f.name }));
      const mergeable = files.length > 1 && files.every((f) => ['pdf', 'jpg', 'jpeg', 'png'].includes(ext(f.name)));
      if (mergeable && window.PDFLib) {
        try {
          const base = files[0].name.replace(/\.[^.]+$/, '');
          parts = [{ blob: await mergeToPdf(files), name: `${base}_외${files.length - 1}건_합본.pdf` }];
        } catch (e) { console.warn('PDF 합치기 실패, 파일을 따로 첨부합니다', e); }
      }
      const title = files.length === 1 ? files[0].name : `${files[0].name} 외 ${files.length - 1}개`;
      ids.push(await createCase(title, parts, S.replaceFor));
    }
    $('#upload').close();
    toast(ids.length > 1 ? `${ids.length}건을 접수했습니다. 3건씩 동시에 검수합니다` : `${ids[0]} 접수 — AI 검수를 시작합니다`);
    await refreshCases();
    kick(true);
    if (ids.length === 1) { S.sig = ''; if (S.replaceFor) { S.detail = null; loadCase(ids[0]); } else location.hash = `#/case/${ids[0]}`; } else { S.filter = 'all'; location.hash = '#/'; renderInbox(); }
  } catch (e) {
    $('#upload-msg').textContent = '올리지 못했습니다: ' + e.message;
  } finally { btn.disabled = false; btn.textContent = '검수 시작'; }
}

/* ---------------- 건 상세 ---------------- */
async function loadCase(id, fromTick) {
  let c;
  try { c = await api(`/api/cases/${id}`); } catch (e) {
    $('#view-case').innerHTML = `<a class="back" href="#/">← 검수함</a><div class="error-box" style="margin-top:12px">${esc(e.message)}</div>`; return;
  }
  c._fetched = Date.now(); c.server_now = c.summary.server_now;
  const firstLoad = !S.detail || S.detail.id !== id;
  S.detail = c;
  const sig = [c.status, c.finished_at, JSON.stringify(c.review), (c.history || []).length].join('|');
  if (!firstLoad && fromTick && sig === S.sig) { if (RUNNING.includes(c.status)) renderProgress(c); return; }
  S.sig = sig;
  renderCase(c, firstLoad);
}
function renderCase(c, firstLoad) {
  const v = $('#view-case');
  const keepViewer = !firstLoad && $('#viewer');
  const r = c.result;
  const head = `
    <div class="case-head">
      <div><a class="back" href="#/">← 검수함</a>
        <div class="case-title">${esc(c.id)} · ${esc(r?.po_number || c.title)}</div>
        <div class="muted">${esc(c.title)} · 접수 ${fmtTime(c.created_at)} · ${stateBadge({ ...c.summary, _fetched: c._fetched })}</div></div>
      <div class="case-actions">
        ${RUNNING.includes(c.status) ? '' : `<button class="secondary" data-act="rerun">같은 서류로 다시 검수</button><button class="secondary" data-act="replace">서류 바꿔 다시 검수</button>`}
        <button class="ghost" data-act="raw">처리 로그</button>
        ${RUNNING.includes(c.status) ? '' : '<button class="ghost danger" data-act="delete">삭제</button>'}
      </div>
    </div>`;
  const viewer = keepViewer ? '' : `<div class="viewer" id="viewer">
      ${c.files.length > 1 ? `<div class="viewer-tabs">${c.files.map((f, i) => `<button data-file="${i}" class="${i === 0 ? 'active' : ''}">${esc(f.name)}</button>`).join('')}</div>` : ''}
      <div id="viewer-body">${fileView(c, 0)}</div></div>`;
  let right;
  if (RUNNING.includes(c.status)) right = `<div class="card progress-card" id="progress"></div>`;
  else if (c.status === 'error') right = `<div class="error-box"><b>검수하지 못했습니다</b><br>${esc(c.error || '')}<div class="actions"><button class="primary" data-act="rerun">다시 검수</button></div></div>`;
  else right = resultView(c);
  right += historyView(c);

  if (keepViewer) {
    $('#case-head').innerHTML = head; $('#case-right').innerHTML = right;
  } else {
    v.innerHTML = `<div id="case-head">${head}</div><div class="case-grid">${viewer}<div class="col" id="case-right">${right}</div></div>`;
    $$('#viewer [data-file]').forEach((b) => b.onclick = () => {
      $$('#viewer [data-file]').forEach((x) => x.classList.toggle('active', x === b));
      $('#viewer-body').innerHTML = fileView(c, +b.dataset.file);
    });
  }
  if (RUNNING.includes(c.status)) renderProgress(c);
  bindCase(c);
}
function fileView(c, i) {
  const f = c.files[i]; if (!f) return '<div class="muted" style="padding:20px">서류가 없습니다</div>';
  const url = `/api/cases/${c.id}/file/${i}`;
  if (f.type.startsWith('image/') && !f.type.includes('tif') && !f.type.includes('heic')) return `<img src="${url}" alt="${esc(f.name)}">`;
  if (f.type === 'application/pdf') return `<iframe src="${url}#view=FitH" title="${esc(f.name)}"></iframe>`;
  return `<div style="padding:20px">${esc(f.name)}<br><a href="${url}" download>내려받아 보기</a></div>`;
}
function renderProgress(c) {
  const el = $('#progress'); if (!el) return;
  const p = progressOf(c);
  const ahead = c.status === 'queued' ? S.cases.filter((x) => x.status === 'queued' && x.created_at < c.created_at).length : 0;
  const msg = c.status === 'queued' ? `차례를 기다리는 중${ahead ? ` (앞에 ${ahead}건)` : ''}` : c.status === 'uploading' ? '서류를 Upstage로 올리는 중' : `AI가 서류를 검토하고 있습니다 · ${Math.round(p.sec)}초 경과 (보통 ${Math.round(p.est)}초 안팎)`;
  el.innerHTML = `<div class="card-head">AI 검수 진행</div><div class="card-body">
    <div class="elapsed"><span class="spin"></span> ${msg}</div>
    <ol class="pipeline">${STAGES.map(([n, d], i) => {
      const cls = i < p.stage ? 'done' : i === p.stage ? 'run' : '';
      return `<li class="step ${cls}"><div class="dot">${cls === 'done' ? '✓' : i + 1}</div><div><div class="step-name">${n}</div><div class="step-desc">${d}</div></div></li>`;
    }).join('')}</ol>
    <div class="ai-note">진행 단계는 경과 시간으로 어림한 표시입니다. 다른 건을 봐도 검수는 계속되고, 끝나면 검수함에 표시됩니다. 검수가 끝날 때까지 이 사이트 탭은 열어 두세요.</div></div>`;
}

/* 결과 메시지(■ 판정/근거/조치/참고) 나누기 */
function parseMessage(msg) {
  const out = { lines: [], foot: '' };
  String(msg || '').split(/\n|\\n/).map((s) => s.trim()).filter(Boolean).forEach((l) => {
    if (l.startsWith('본 결과는')) { out.foot = l; return; }
    const m = l.match(/^■\s*([^:：]+)[:：]\s*(.*)$/);
    out.lines.push(m ? { k: m[1].trim(), v: m[2] } : { k: '', v: l });
  });
  return out;
}
const pick = (r, key) => parseMessage(r.message).lines.find((l) => l.k === key)?.v || '';
function docsCheck(c) {
  const ch = c.validate?.checks || [];
  if (!ch.length) return '';
  const has = (pre) => ch.filter((x) => x.name.startsWith(pre) && /present$/.test(x.name)).some((x) => x.passed);
  return `<div class="docs-check">${[['po_', '발주서'], ['gr_', '입고 확인서'], ['inv_', '청구서']].map(([p, n]) => `<span class="doc-chip ${has(p) ? 'yes' : 'no'}">${n}${has(p) ? '' : ' 없음'}</span>`).join('')}</div>`;
}
function itemsTable(items) {
  const cell = (v, diff) => isNum(v) ? `<td class="num ${diff ? 'diff' : ''}">${won(v)}</td>` : '<td class="num na">확인 불가</td>';
  const rows = items.map((i) => {
    const d = (a, b) => isNum(a) && isNum(b) && Number(a) !== Number(b);
    const rc = i.result === '정상' ? '정상' : i.result === '불일치' ? '불일치' : /확인|검토/.test(i.result || '') ? '확인' : '기타';
    return `<tr><td>${esc(i.item_code || '—')}</td><td>${esc(i.item_name || '')}</td>
      ${cell(i.ordered_qty)}${cell(i.received_qty, d(i.received_qty, i.ordered_qty))}${cell(i.billed_qty, d(i.billed_qty, i.received_qty))}
      ${cell(i.po_unit_price)}${cell(i.billed_unit_price, d(i.billed_unit_price, i.po_unit_price))}
      <td><span class="res ${rc}">${esc(i.result || '')}</span></td></tr>`;
  }).join('');
  return `<table class="items"><thead><tr><th>품번</th><th>품명</th><th class="num">발주</th><th class="num">입고</th><th class="num">청구</th><th class="num">발주 단가</th><th class="num">청구 단가</th><th>결과</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="8" class="muted">대조할 품목을 찾지 못했습니다</td></tr>'}</tbody></table>`;
}
function resultView(c) {
  const r = c.result || {}; const cls = DCLS[r.decision] || 'review';
  const msg = parseMessage(r.message);
  const why = msg.lines.find((l) => l.k === '판정')?.v || '';
  const codes = (r.reason_codes || []).map((k) => `<span class="code" title="${esc(CODES[k]?.[1] || '')}">${esc(CODES[k]?.[0] || k)}<b>${esc(k)}</b></span>`).join('');
  const v = c.validate, checks = v?.checks || [], failed = checks.filter((x) => !x.passed);
  const prev = c.previous || [];
  return `
    <div class="decision ${cls}">
      <div class="decision-top"><span class="big">${esc(r.decision)}</span>${r.exception_type && !['없음', r.decision].includes(r.exception_type) ? `<span class="tag">${esc(r.exception_type)}</span>` : ''}
        <span class="meta">AI 1차 판정 · ${c.elapsed ? c.elapsed + '초' : ''} · ${fmtTime(c.finished_at)}</span></div>
      ${why ? `<div class="why">${esc(why.replace(/^(지급승인|지급보류|검토필요)\s*[,，]\s*/, ''))}</div>` : ''}
      ${codes ? `<div class="codes">${codes}</div>` : ''}
      ${docsCheck(c)}
    </div>
    ${nextView(c)}
    <div class="card"><div class="card-head">품목 대조 <span class="muted">빨간 숫자 = 앞 서류와 다름 · 확인 불가 = 서류에서 읽지 못함</span></div>
      <div class="card-body" style="padding:4px 10px">${itemsTable(r.items || [])}</div></div>
    <div class="card"><div class="card-head">AI 판단 근거</div><div class="card-body">
      ${msg.lines.filter((l) => l.k !== '판정').map((l) => `<div class="msg-line">${l.k ? `<span class="k">${esc(l.k)}</span>` : ''}${esc(l.v)}</div>`).join('') || '<span class="muted">근거 문장이 없습니다</span>'}
      <div class="ai-note">${esc(msg.foot || '본 결과는 1차 검토이며 최종 판단은 담당자가 합니다.')}</div></div></div>
    ${v ? `<div class="card"><div class="card-head">서류 완비성 검사 <span class="vpill ${esc(v.verdict)}">${esc(v.verdict || '')}</span></div><div class="card-body">
      ${failed.length ? failed.map((x) => `<div class="chk fail ${x.severity}">${x.severity === 'error' ? '필수' : '선택'} · ${esc(CHECKS[x.name] || x.name)} — 비어 있거나 조건에 맞지 않음</div>`).join('') : `<div class="chk pass">✓ 규칙 ${checks.length}개 모두 통과</div>`}
      ${checks.length ? `<details><summary>규칙 ${checks.length}개 전체</summary><div class="checks">${checks.map((x) => `<div class="chk ${x.passed ? 'pass' : 'fail ' + x.severity}">${x.passed ? '✓' : '✗'} ${esc(CHECKS[x.name] || x.name)}</div>`).join('')}</div></details>` : ''}
    </div></div>` : ''}
    ${prev.length ? `<div class="card"><div class="card-head">이전 판정 ${prev.length}건</div><div class="card-body">${prev.slice().reverse().map((p) => `<div class="msg-line"><span class="dbadge ${DCLS[p.result?.decision] || ''}">${esc(p.result?.decision)}</span> ${esc(p.result?.exception_type || '')} · ${fmtTime(p.at)}${p.review ? ` → 담당자 ${esc(p.review.action)}` : ''}</div>`).join('')}</div></div>` : ''}`;
}

/* 판정별 '다음 업무' — 결과를 받은 담당자가 바로 하는 일 */
function nextView(c) {
  const r = c.result || {}, s = c.summary, rv = c.review;
  const kv = () => `<table class="kv">
        <tr><td>발주번호</td><td><b>${esc(r.po_number || '확인 불가')}</b></td></tr>
        <tr><td>공급가액</td><td class="num">${won(s.amount?.supply)}원</td></tr>
        <tr><td>세액</td><td class="num">${won(s.amount?.tax)}원</td></tr>
        <tr class="total"><td>합계</td><td class="num">${won(s.amount?.total)}원</td></tr>
        <tr><td>지급예정일</td><td>${esc(s.pay_date || '서류에 없음')}</td></tr>
      </table>`;
  if (rv) {
    const k = rv.action === '지급 확정' ? 'ok' : 'hold';
    return `<div class="card next"><div class="card-head">처리 완료</div><div class="card-body">
      <div class="done-box ${k}"><div><b>✓ ${esc(rv.action)}</b> <span class="muted">${fmtTime(rv.at)}${rv.override ? ' · AI 판정과 다르게 처리' : ''}</span>
        ${rv.memo ? `<div>메모: ${esc(rv.memo)}</div>` : ''}</div><button class="ghost" data-act="unreview">처리 취소</button></div>
      ${rv.action === '지급 확정' ? `<div style="margin-top:8px">${kv()}</div>` : '<div class="muted" style="margin-top:8px">공급사가 수정 세금계산서나 근거 자료를 보내오면 아래 버튼으로 서류를 바꿔 다시 검수하세요.</div>'}
      <div class="actions">${rv.action === '지급 확정'
        ? `<button class="primary" data-act="csv">지급전표 CSV 내려받기</button><button class="secondary" data-act="voucher">전표 요약 복사</button>`
        : `<button class="primary" data-act="replace">수정 서류 받아 다시 검수</button>`}</div></div></div>`;
  }
  const memo = (need) => `<textarea id="memo" rows="2" placeholder="${need ? '확인한 내용과 처리 사유를 적어 주세요 (필수)' : '메모 (AI 판정과 다르게 처리할 때는 필수)'}"></textarea>`;
  if (r.decision === '지급승인') {
    return `<div class="card next"><div class="card-head">다음 업무 · 지급전표 등록 <span class="muted">세 서류가 맞습니다</span></div><div class="card-body">
      ${kv()}
      ${pick(r, '참고') ? `<div class="msg-line muted" style="margin-top:8px">참고: ${esc(pick(r, '참고'))}</div>` : ''}
      <div class="actions"><button class="secondary" data-act="voucher">전표 요약 복사</button><button class="secondary" data-act="csv">전표 CSV</button></div>
      <div class="finalize"><div class="lbl">담당자 최종 처리</div>${memo(false)}
        <div class="actions"><button class="primary" data-final="지급 확정">지급 확정</button><button class="secondary" data-final="지급 보류">보류로 바꾸기</button></div></div>
    </div></div>`;
  }
  if (r.decision === '지급보류') {
    const bad = (r.items || []).filter((i) => i.result === '불일치');
    return `<div class="card next"><div class="card-head">다음 업무 · 공급사에 정정 요청 <span class="muted">숫자가 실제로 다릅니다</span></div><div class="card-body">
      ${bad.length ? `<ul style="margin:0 0 8px;padding-left:18px">${bad.map((i) => `<li><b>${esc(i.item_code || '')}</b> ${esc(i.item_name)} — 발주 ${won(i.ordered_qty)} · 입고 ${won(i.received_qty)} · 청구 ${won(i.billed_qty)}${isNum(i.billed_unit_price) && Number(i.billed_unit_price) !== Number(i.po_unit_price) ? ` · 단가 ${won(i.po_unit_price)}→${won(i.billed_unit_price)}` : ''}</li>`).join('')}</ul>` : ''}
      <div class="field"><label for="mail-to">받는 사람</label><input id="mail-to" type="email" placeholder="공급사 담당자 이메일"></div>
      <div class="field"><label for="mail-subj">제목</label><input id="mail-subj" type="text" value="${esc(`[정정 요청] 발주번호 ${r.po_number || ''} 청구 내역 확인 부탁드립니다`)}"></div>
      <textarea id="mail-body" rows="6">${esc(mailDraft(r))}</textarea>
      <div class="actions"><button class="primary" data-act="mail">메일 앱에서 열기</button><button class="secondary" data-act="mailcopy">본문 복사</button></div>
      <div class="finalize"><div class="lbl">담당자 최종 처리</div>${memo(false)}
        <div class="actions"><button class="primary" data-final="지급 보류">지급 보류 확정</button><button class="secondary" data-final="지급 확정">그래도 지급 확정</button></div></div>
    </div></div>`;
  }
  const todos = reviewTodos(c);
  return `<div class="card next"><div class="card-head">다음 업무 · 담당자 확인 <span class="muted">AI가 확신할 수 없어 넘긴 건입니다</span></div><div class="card-body">
    <div class="muted" style="margin-bottom:4px">왼쪽 원본과 대조하며 하나씩 확인해 주세요</div>
    ${todos.map((t, k) => `<label class="todo-item"><input type="checkbox" data-todo="${k}"><span>${esc(t[0])}<small>${esc(t[1] || '')}</small></span></label>`).join('')}
    <details style="margin-top:8px"><summary>구매 · 입고 담당자에게 확인 요청 보내기</summary>
      <textarea id="ask-body" rows="5" style="margin-top:6px">${esc(askDraft(r))}</textarea>
      <div class="actions"><button class="secondary" data-act="askcopy">확인 요청 복사</button></div></details>
    <div class="finalize"><div class="lbl">확인 후 최종 처리 <span class="muted" id="todo-left"></span></div>${memo(true)}
      <div class="actions"><button class="primary" data-final="지급 확정" disabled>지급 확정</button><button class="secondary" data-final="지급 보류" disabled>지급 보류</button></div></div>
  </div></div>`;
}
function reviewTodos(c) {
  const r = c.result || {}; const out = [];
  (r.reason_codes || []).forEach((k) => out.push([CODES[k]?.[0] || k, CODES[k]?.[1] || '']));
  const ch = c.validate?.checks || [];
  const missing = ['po_', 'gr_', 'inv_'].filter((p) => ch.some((x) => x.name.startsWith(p)) && !ch.filter((x) => x.name.startsWith(p) && /present$/.test(x.name)).some((x) => x.passed));
  const docName = { po_: '발주서', gr_: '입고 확인서', inv_: '청구서' };
  missing.forEach((p) => out.push([`${docName[p]} 확인`, '서류에서 찾지 못했습니다. 정말 빠졌는지 원본에서 확인하고, 빠졌다면 받아서 서류 바꿔 다시 검수하세요']));
  ch.filter((x) => !x.passed && x.severity === 'error' && !missing.some((p) => x.name.startsWith(p))).forEach((x) => out.push([`${CHECKS[x.name] || x.name} 확인`, '서류에서 읽지 못했거나 비어 있습니다']));
  (r.items || []).forEach((i) => {
    const na = ['ordered_qty', 'received_qty', 'billed_qty', 'po_unit_price', 'billed_unit_price'].filter((k) => !isNum(i[k]));
    if (na.length || /확인|검토/.test(i.result || '')) out.push([`${i.item_code || ''} ${i.item_name || ''} 원본 대조`.trim(), na.length ? '읽지 못한 값이 있습니다' : '품번 · 수량 · 단위를 원본에서 확인']);
  });
  if (!out.length) out.push(['원본 서류 전체 확인', 'AI가 검토필요로 넘긴 사유를 근거 칸에서 확인하세요']);
  const seen = new Set();
  return out.filter((t) => !seen.has(t[0]) && seen.add(t[0])).slice(0, 7);
}
function mailDraft(r) {
  const bad = (r.items || []).filter((i) => i.result === '불일치');
  return `안녕하세요.\n\n발주번호 ${r.po_number || ''} 건의 대금 청구를 검수한 결과, 아래 항목에서 차이가 확인되어 지급을 보류하였습니다.\n\n` +
    bad.map((i) => `- ${i.item_code || ''} ${i.item_name}: 발주 ${won(i.ordered_qty)} / 입고 ${won(i.received_qty)} / 청구 ${won(i.billed_qty)}, 청구 단가 ${won(i.billed_unit_price)}원`).join('\n') +
    `\n\n${pick(r, '조치') || pick(r, '근거')}\n\n수정 세금계산서 또는 근거 자료를 회신해 주시면 확인 후 바로 지급 처리하겠습니다.\n\n감사합니다.`;
}
function askDraft(r) {
  return `[지급 검수 확인 요청] 발주번호 ${r.po_number || '확인 불가'}\n사유: ${(r.reason_codes || []).map((k) => CODES[k]?.[0] || k).join(', ')}\n` +
    `${pick(r, '근거') ? '내용: ' + pick(r, '근거') + '\n' : ''}${pick(r, '조치') ? '요청: ' + pick(r, '조치') + '\n' : ''}확인 후 회신 부탁드립니다.`;
}
function voucherText(c) {
  const r = c.result, s = c.summary;
  return `[지급전표] 접수 ${c.id} / 발주번호 ${r.po_number}\n공급가액 ${won(s.amount?.supply)}원 / 세액 ${won(s.amount?.tax)}원 / 합계 ${won(s.amount?.total)}원\n지급예정일 ${s.pay_date || '-'}\n` +
    (r.items || []).map((i) => `- ${i.item_code || ''} ${i.item_name} ${won(i.billed_qty)} × ${won(i.billed_unit_price)}원`).join('\n');
}
function historyView(c) {
  const h = (c.history || []).slice().reverse();
  if (!h.length) return '';
  return `<div class="card"><div class="card-head">처리 이력</div><div class="card-body"><ul class="timeline">
    ${h.map((e) => `<li><span class="t">${fmtTime(e.at)}</span><span>${esc(e.what)}${e.detail ? `<div class="d">${esc(e.detail)}</div>` : ''}</span></li>`).join('')}</ul></div></div>`;
}

function bindCase(c) {
  const id = c.id;
  $$('#view-case [data-act]').forEach((b) => b.onclick = async () => {
    const a = b.dataset.act;
    try {
      if (a === 'rerun') {
        if (!confirm('같은 서류로 AI 검수를 다시 할까요? 지금 판정과 담당자 처리는 이전 판정으로 옮겨집니다.')) return;
        await post(`/api/cases/${id}/rerun`, { reason: '같은 서류로 다시 검수' }); S.sig = ''; await refreshCases(); kick(true); loadCase(id);
      }
      if (a === 'replace') openUpload(id);
      if (a === 'delete') {
        if (!confirm(`${id}를 삭제할까요? 올린 서류와 검수 결과가 모두 지워집니다.`)) return;
        await api(`/api/cases/${id}`, { method: 'DELETE' }); toast(`${id} 삭제`); await refreshCases(); location.hash = '#/';
      }
      if (a === 'raw') window.open(`/api/cases/${id}/raw`, '_blank');
      if (a === 'voucher') copy(voucherText(c), '전표 요약', id);
      if (a === 'csv') downloadCsv([id]);
      if (a === 'mailcopy') copy($('#mail-body').value, '정정 요청 메일', id);
      if (a === 'askcopy') copy($('#ask-body').value, '확인 요청', id);
      if (a === 'mail') {
        const to = $('#mail-to').value.trim();
        location.href = `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent($('#mail-subj').value)}&body=${encodeURIComponent($('#mail-body').value)}`;
        post(`/api/cases/${id}/event`, { what: '정정 요청 메일 작성', detail: to ? `받는 사람 ${to}` : '' }).catch(() => {});
      }
      if (a === 'unreview') { await post(`/api/cases/${id}/unreview`); S.sig = ''; await refreshCases(); loadCase(id); }
    } catch (e) { toast(e.message); }
  });
  const todos = $$('#view-case [data-todo]');
  const syncTodo = () => {
    const left = todos.filter((t) => !t.checked).length;
    $$('#view-case [data-final]').forEach((b) => { if (todos.length) b.disabled = left > 0; });
    if ($('#todo-left')) $('#todo-left').textContent = left ? `확인 항목 ${left}개 남음` : '모두 확인함';
  };
  todos.forEach((t) => t.onchange = syncTodo); if (todos.length) syncTodo();
  $$('#view-case [data-final]').forEach((b) => b.onclick = async () => {
    const memo = $('#memo')?.value.trim() || '';
    const checked = todos.filter((t) => t.checked).map((t) => t.closest('label').querySelector('span').firstChild.textContent);
    try {
      await post(`/api/cases/${id}/review`, { action: b.dataset.final, memo, checked });
      toast(`${id} · ${b.dataset.final}`); S.sig = ''; await refreshCases(); loadCase(id);
    } catch (e) { toast(e.message); $('#memo')?.focus(); }
  });
}

init().catch((e) => { document.body.innerHTML = `<div class="error-box" style="margin:40px">서버에 연결하지 못했습니다: ${esc(e.message)}<br>잠시 뒤 새로 고침해 주세요. 계속되면 Vercel 배포 상태와 환경변수를 확인하세요.</div>`; });
