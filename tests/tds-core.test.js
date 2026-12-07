const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../assets/tds-core.js");

const LINE =
  "tds_signal_mv=1396 tds_ppm=15.12 v_a=1419 v_b=1373 range=direct cal=user scale=11.1000 id=9295A8";

function reading(ppm, overrides = {}) {
  return { type: "reading", ppm, mv: 1400 - ppm, range: "direct", cal: "user", id: "9295A8", scale: 11.1, ...overrides };
}

test("parseLine đọc đủ các trường của dòng đo", () => {
  const r = core.parseLine(LINE);
  assert.equal(r.type, "reading");
  assert.equal(r.mv, 1396);
  assert.equal(r.ppm, 15.12);
  assert.equal(r.range, "direct");
  assert.equal(r.id, "9295A8");
  assert.equal(r.scale, 11.1);
});

test("parseLine đọc được dòng của firmware cũ không có id", () => {
  const r = core.parseLine("tds_signal_mv=-0.012 tds_ppm=0.00 raw_avg=-1.5 range=ads_256mv");
  assert.equal(r.type, "reading");
  assert.equal(r.mv, -0.012);
  assert.equal(r.id, "");
});

test("parseLine nhận ra lỗi, hiệu chỉnh và dòng khác", () => {
  assert.deepEqual(core.parseLine("error=cal_needs_wet_probe").code, "cal_needs_wet_probe");
  assert.equal(core.parseLine("cal=ok scale=10.6 ref_ppm=19.2 signal_mv=1180").type, "cal");
  assert.equal(core.parseLine("ets Jul 29 2019 12:21:46").type, "other");
  assert.equal(core.parseLine("").type, "other");
});

test("summarize chưa ổn định khi chưa đủ mẫu", () => {
  const s = core.summarize([reading(10), reading(10)]);
  assert.equal(s.count, 2);
  assert.equal(s.isStable, false);
});

test("summarize ổn định khi đủ mẫu và dao động nhỏ", () => {
  const rs = Array.from({ length: 5 }, (_, i) => reading(15 + (i % 2) * 0.1));
  const s = core.summarize(rs);
  assert.equal(s.isStable, true);
  assert.ok(Math.abs(s.ppmMean - 15.04) < 1e-9);
});

test("summarize không ổn định khi dao động lớn hoặc đầu dò khô", () => {
  const noisy = Array.from({ length: 5 }, (_, i) => reading(10 + i));
  assert.equal(core.summarize(noisy).isStable, false);
  const dry = Array.from({ length: 5 }, () => reading(0, { range: "open" }));
  const s = core.summarize(dry);
  assert.equal(s.isStable, false);
  assert.equal(s.isWet, false);
});

test("summarize chỉ xét cửa sổ gần nhất", () => {
  const rs = [reading(50), ...Array.from({ length: 5 }, () => reading(12))];
  assert.equal(core.summarize(rs).isStable, true);
});

test("parsePenPpm nhận dấu phẩy và từ chối giá trị sai", () => {
  assert.deepEqual(core.parsePenPpm("12,5"), { ok: true, value: 12.5 });
  assert.deepEqual(core.parsePenPpm(" 8 "), { ok: true, value: 8 });
  assert.equal(core.parsePenPpm("").ok, false);
  assert.equal(core.parsePenPpm("abc").ok, false);
  assert.equal(core.parsePenPpm("-3").ok, false);
  assert.equal(core.parsePenPpm("5000").ok, false);
});

test("buildRecord tính chênh lệch và không cho sửa bản ghi", () => {
  const s = core.summarize(Array.from({ length: 5 }, () => reading(15)));
  const rec = core.buildRecord({ summary: s, penPpm: 12, note: " Điểm A ", now: new Date("2026-11-26T07:00:00Z"), sequence: 3 });
  assert.equal(rec.diffPpm, 3);
  assert.equal(rec.diffPercent, 25);
  assert.equal(rec.note, "Điểm A");
  assert.equal(rec.deviceId, "9295A8");
  assert.equal(rec.time, "2026-11-26T07:00:00.000Z");
  assert.ok(Object.isFrozen(rec));
});

test("buildRecord không chia cho 0 khi bút đo 0 ppm", () => {
  const s = core.summarize(Array.from({ length: 5 }, () => reading(0.5)));
  const rec = core.buildRecord({ summary: s, penPpm: 0, note: "", now: new Date(), sequence: 1 });
  assert.equal(rec.diffPercent, null);
});

test("diffStats tổng hợp chênh lệch", () => {
  assert.equal(core.diffStats([]), null);
  const stats = core.diffStats([{ diffPpm: 1 }, { diffPpm: -3 }]);
  assert.deepEqual(stats, { count: 2, meanDiff: -1, maxAbsDiff: 3 });
});

test("toCsv có BOM, tiêu đề và thoát dấu phẩy/ngoặc kép trong ghi chú", () => {
  const s = core.summarize(Array.from({ length: 5 }, () => reading(15)));
  const rec = core.buildRecord({ summary: s, penPpm: 14, note: 'Nhà "A", tầng 2', now: new Date("2026-11-26T07:00:00Z"), sequence: 1 });
  const csv = core.toCsv([rec]);
  assert.ok(csv.startsWith("﻿STT,"));
  const lines = csv.trim().split("\r\n");
  assert.equal(lines.length, 2);
  assert.ok(lines[1].endsWith('"Nhà ""A"", tầng 2"'));
  assert.ok(lines[1].includes(",14,1,"));
});

test("parseLine đọc hệ số k và phiên bản đường cong của firmware bảng tra", () => {
  const r = core.parseLine("tds_signal_mv=1263 tds_ppm=26.71 v_a=1284 v_b=1241 range=direct cal=default k=1.0000 curve=v1 id=9295A8");
  assert.equal(r.k, 1);
  assert.equal(r.curve, "v1");
});

test("buildRecord ghi k và đường cong; firmware cũ vẫn ghi scale vào cột hệ số", () => {
  const now = new Date("2026-11-27T02:00:00Z");
  const v1 = core.summarize(Array.from({ length: 5 }, () => reading(27, { k: 1.02, curve: "v1", scale: undefined })));
  const recV1 = core.buildRecord({ summary: v1, penPpm: 27, note: "", now, sequence: 1 });
  assert.equal(recV1.scale, 1.02);
  assert.equal(recV1.curve, "v1");
  const legacy = core.summarize(Array.from({ length: 5 }, () => reading(27)));
  const recOld = core.buildRecord({ summary: legacy, penPpm: 27, note: "", now, sequence: 2 });
  assert.equal(recOld.scale, 11.1);
  assert.equal(recOld.curve, "");
});

test("parseLine đọc nhật ký lưu trong mạch", () => {
  assert.equal(core.parseLine("log_begin count=2").type, "log_begin");
  assert.equal(core.parseLine("log_begin count=2").count, 2);
  const row = core.parseLine("log_rec seq=4 unix=1733011200 mv=2241 ppm=8.36 range=direct");
  assert.equal(row.type, "stored");
  assert.equal(row.seq, 4);
  assert.equal(row.ppm, 8.36);
  assert.equal(row.bootMs, 0);
  assert.equal(core.parseLine("log_rec seq=5 unix=0 boot_ms=12000 mv=1900 ppm=12.10 range=direct").bootMs, 12000);
  assert.equal(core.parseLine("log_end count=2").type, "log_end");
  assert.equal(core.parseLine("log=cleared").type, "log_cleared");
  assert.equal(core.parseLine("log_rec seq=no unix=0 mv=1 ppm=1 range=direct").type, "other");
});

test("storedToCsv ghi giờ GMT+7 và ppm hai số lẻ", () => {
  const unix = 1733011200;
  const csv = core.storedToCsv([{ seq: 4, unix, mv: 2241, ppm: 8.3, range: "direct" }]);
  assert.ok(csv.startsWith("﻿seq,unix,thoi_gian_gmt7,thoi_gian_utc,mv,ppm,range"));
  const gmt7 = new Date((unix + 7 * 3600) * 1000).toISOString().slice(0, 19).replace("T", " ");
  assert.ok(csv.includes(`4,${unix},${gmt7},${new Date(unix * 1000).toISOString()},2241,8.30,direct`));
});

test("toCsv có cột đường cong", () => {
  const s = core.summarize(Array.from({ length: 5 }, () => reading(15, { k: 1, curve: "v1" })));
  const rec = core.buildRecord({ summary: s, penPpm: 14, note: "", now: new Date("2026-11-27T02:00:00Z"), sequence: 1 });
  const [header, row] = core.toCsv([rec]).replace("\ufeff", "").trim().split("\r\n");
  const cols = header.split(",");
  assert.equal(row.split(",")[cols.indexOf("Duong cong")], "v1");
});
