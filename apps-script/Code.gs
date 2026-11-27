/**
 * ค้นหาสินค้า — data API for the GitHub Pages app
 *
 * Reads your PRIVATE Google Sheet and returns only the columns the app needs,
 * only for products with status = show. The sheet's ID is kept in Script
 * properties, so it never appears in this code or on GitHub.
 *
 * Setup (once):
 *   1. Project Settings ⚙ → Script properties → Add property
 *        Property: SHEET_ID    Value: the ID from your sheet's URL
 *        (https://docs.google.com/spreadsheets/d/ THIS_PART /edit)
 *   2. Run testBuild once and allow access when Google asks.
 *   3. Deploy → New deployment → type: Web app
 *        Execute as: Me      Who has access: Anyone
 *      Copy the URL ending in /exec into config.js on GitHub.
 *
 * After editing the sheet, customers see the change within CACHE_SECONDS.
 * Run clearCache to make it show immediately.
 */

const CACHE_SECONDS = 300;          // 5 minutes
const PRODUCT_SHEET = 'สินค้า';
const GROUP_SHEET = 'กลุ่ม';
const CHUNK = 30000;                // CacheService allows max 100 KB per value

function doGet() {
  let body;
  try {
    body = getData_();
  } catch (err) {
    body = JSON.stringify({ error: String(err && err.message || err) });
  }
  return ContentService.createTextOutput(body).setMimeType(ContentService.MimeType.JSON);
}

function getData_() {
  const cache = CacheService.getScriptCache();
  const n = Number(cache.get('data_n') || 0);
  if (n) {
    const keys = [];
    for (let i = 0; i < n; i++) keys.push('data_' + i);
    const parts = cache.getAll(keys);
    if (keys.every(k => parts[k] != null)) return keys.map(k => parts[k]).join('');
  }
  const json = JSON.stringify(buildData_());
  try {
    const items = { data_n: String(Math.ceil(json.length / CHUNK)) };
    for (let i = 0; i * CHUNK < json.length; i++) items['data_' + i] = json.substr(i * CHUNK, CHUNK);
    cache.putAll(items, CACHE_SECONDS);
  } catch (err) { /* too big to cache: still return fresh data */ }
  return json;
}

function buildData_() {
  const id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
  if (!id) throw new Error('SHEET_ID is not set in Script properties');
  const ss = SpreadsheetApp.openById(id);

  const rows = name => {
    const sh = ss.getSheetByName(name);
    if (!sh) throw new Error('Sheet not found: ' + name);
    const v = sh.getDataRange().getValues();
    const head = v.shift().map(h => String(h).trim());
    return v.map(r => { const o = {}; head.forEach((h, i) => { o[h] = r[i]; }); return o; });
  };
  const s = x => (x === null || x === undefined) ? '' : String(x).trim();
  const num = x => {
    const n = typeof x === 'number' ? x : parseFloat(String(x).replace(/,/g, ''));
    return isFinite(n) ? n : 0;
  };

  const groups = rows(GROUP_SHEET)
    .filter(r => s(r['กลุ่ม']))
    .map(r => [s(r['กลุ่ม']), s(r['ไฟล์ต้นทาง']), s(r['คำพ้อง']), s(r['ประเภทงาน']), s(r['คำอธิบาย']), s(r['ซื้อคู่กัน'])]);

  const products = rows(PRODUCT_SHEET)
    .filter(r => s(r['status']).toLowerCase() === 'show' && s(r['CODE']))
    .map(r => [
      s(r['CODE']),
      s(r['NAME']),
      Math.round(num(r['PRICE_3']) * 100) / 100,
      s(r['UNIT_TYPE']),
      s(r['กลุ่ม']),
      Math.max(0, num(r['QTY2_RATE'])),
      // display_name: the customer-friendly name. Sent only when it differs from NAME, to keep the data small.
      (s(r['display_name']) && s(r['display_name']) !== s(r['NAME'])) ? s(r['display_name']) : ''
    ]);

  return { v: 2, updated: new Date().toISOString(), groups: groups, products: products };
}

/** Run this after editing the sheet to show changes immediately. */
function clearCache() {
  const cache = CacheService.getScriptCache();
  const n = Number(cache.get('data_n') || 0);
  const keys = ['data_n'];
  for (let i = 0; i < n; i++) keys.push('data_' + i);
  cache.removeAll(keys);
}

/* ------------------------------------------------------------------------
 * ยอดขาย: after each ปิดการขาย the app POSTs the bill here.
 *   - one row in the sheet "ยอดขาย": เลขที่บิล | วันเวลา | จำนวนรายการ | ยอดสุทธิ | สลิป | รหัสอ้างอิง
 *   - the receipt picture goes to Google Drive: สลิปการขาย / 2569-11-28 / ใบเสร็จ-691128-001.png
 *
 * Setup (once):
 *   1. Script properties → add  SALES_KEY = a code you choose (e.g. kitti2569). Type the same code once
 *      on each phone in the app (ตะกร้า → สรุปการขาย → รหัสบันทึกยอด). Without it nobody else can add sales.
 *   2. Optional: SLIP_FOLDER_ID = the ID of a Drive folder to use. If empty, a folder named
 *      SLIP_FOLDER_NAME is created in your My Drive the first time.
 *   3. Run testSales once and allow access to Google Drive when Google asks.
 *   4. Deploy → Manage deployments → ✏️ → Version: New version → Deploy (same URL).
 * ------------------------------------------------------------------------ */
const SALES_SHEET = 'ยอดขาย';
const SLIP_FOLDER_NAME = 'สลิปการขาย';
const TZ = 'Asia/Bangkok';

function doPost(e) {
  let out;
  try {
    out = saveSale_(JSON.parse(e.postData.contents));
  } catch (err) {
    out = { ok: false, error: String(err && err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function saveSale_(b) {
  const props = PropertiesService.getScriptProperties();
  const key = props.getProperty('SALES_KEY');
  if (!key) throw new Error('SALES_KEY is not set in Script properties');
  if (String(b.key || '') !== key) throw new Error('bad key');
  if (!b.no || !b.when || !b.id) throw new Error('missing bill data');

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sh = salesSheet_();
    const id = String(b.id);
    // the app may send the same bill again if the first answer was lost: skip it
    const last = sh.getLastRow();
    if (last > 1) {
      const n = Math.min(2000, last - 1);
      const ids = sh.getRange(last - n + 1, 6, n, 1).getValues();
      for (let i = 0; i < ids.length; i++) if (String(ids[i][0]) === id) return { ok: true, dup: true };
    }
    const when = new Date(b.when);
    let url = '';
    if (b.slip) {
      const blob = Utilities.newBlob(Utilities.base64Decode(b.slip), 'image/png', 'ใบเสร็จ-' + b.no + '.png');
      url = dayFolder_(when).createFile(blob).getUrl();
    }
    sh.appendRow(["'" + b.no, when, Number(b.items) || 0, Number(b.total) || 0, url, id]);
    return { ok: true, url: url };
  } finally {
    lock.releaseLock();
  }
}

function salesSheet_() {
  const id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
  if (!id) throw new Error('SHEET_ID is not set in Script properties');
  const ss = SpreadsheetApp.openById(id);
  let sh = ss.getSheetByName(SALES_SHEET);
  if (!sh) {
    sh = ss.insertSheet(SALES_SHEET);
    sh.appendRow(['เลขที่บิล', 'วันเวลา', 'จำนวนรายการ', 'ยอดสุทธิ', 'สลิป', 'รหัสอ้างอิง']);
    sh.setFrozenRows(1);
    sh.getRange('1:1').setFontWeight('bold');
    sh.getRange('B:B').setNumberFormat('dd/mm/yyyy hh:mm');
    sh.getRange('D:D').setNumberFormat('#,##0.00');
  }
  return sh;
}

/** Folder for one day, named in the Buddhist year: 2569-11-28 */
function dayFolder_(when) {
  const props = PropertiesService.getScriptProperties();
  let root = null;
  const rootId = props.getProperty('SLIP_FOLDER_ID');
  if (rootId) { try { root = DriveApp.getFolderById(rootId); } catch (e) { root = null; } }
  if (!root) {
    const it = DriveApp.getFoldersByName(SLIP_FOLDER_NAME);
    root = it.hasNext() ? it.next() : DriveApp.createFolder(SLIP_FOLDER_NAME);
    props.setProperty('SLIP_FOLDER_ID', root.getId());
  }
  const name = (Number(Utilities.formatDate(when, TZ, 'yyyy')) + 543) + Utilities.formatDate(when, TZ, '-MM-dd');
  const days = root.getFoldersByName(name);
  return days.hasNext() ? days.next() : root.createFolder(name);
}

/** Run once from the editor: asks for Drive access, creates the ยอดขาย sheet and today's folder. */
function testSales() {
  const sh = salesSheet_();
  const f = dayFolder_(new Date());
  Logger.log('Sheet: ' + sh.getName() + ' (' + (sh.getLastRow() - 1) + ' bills)');
  Logger.log('Today\'s slip folder: ' + f.getUrl());
  if (!PropertiesService.getScriptProperties().getProperty('SALES_KEY')) Logger.log('⚠ Add SALES_KEY in Script properties');
}

/** Run once from the editor to grant access and check the numbers. */
function testBuild() {
  const d = buildData_();
  Logger.log(d.groups.length + ' groups, ' + d.products.length + ' products (status = show)');
}
