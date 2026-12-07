/*
 * Logic thuần (không đụng giao diện) của phần mềm khảo sát TDS:
 * đọc dòng serial, đánh giá độ ổn định, tạo bản ghi, xuất CSV.
 * Chạy được cả trong trình duyệt (window.TdsCore) lẫn Node (module.exports) để kiểm thử.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.TdsCore = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const FIELD_RE = /([a-z0-9_]+)=(\S+)/g;
  // "scale": hệ số tuyến tính của firmware cũ; "k": hệ số riêng của mạch với firmware bảng tra.
  const NUMERIC_FIELDS = ["tds_signal_mv", "tds_ppm", "v_a", "v_b", "scale", "k"];

  // Cửa sổ đánh giá ổn định: 5 lần đo = 5 giây với firmware báo 1 lần/giây.
  const STABLE_WINDOW = 5;
  const STABLE_ABS_PPM = 0.2;
  const STABLE_REL = 0.02;

  function parseFields(line) {
    const fields = {};
    for (const match of String(line).matchAll(FIELD_RE)) {
      fields[match[1]] = match[2];
    }
    return fields;
  }

  /**
   * Phân loại một dòng serial từ firmware.
   * Trả về {type: "reading"|"error"|"cal"|"other", ...}.
   */
  function parseLine(line) {
    const text = String(line).trim();
    const fields = parseFields(text);
    if (text.startsWith("log_begin")) {
      return { type: "log_begin", count: Number(fields.count) || 0, text };
    }
    if (text.startsWith("log_end")) {
      return { type: "log_end", count: Number(fields.count) || 0, text };
    }
    if (fields.log === "cleared") {
      return { type: "log_cleared", text };
    }
    if (text.startsWith("log_rec")) {
      const seq = Number(fields.seq);
      const mv = Number(fields.mv);
      const ppm = Number(fields.ppm);
      if (!Number.isFinite(seq) || !Number.isFinite(mv) || !Number.isFinite(ppm)) {
        return { type: "other", text };
      }
      return {
        type: "stored",
        seq,
        mv,
        ppm,
        unix: Number(fields.unix) || 0,
        bootMs: Number(fields.boot_ms) || 0,
        range: fields.range || "",
        text,
      };
    }
    if (fields.error) {
      return { type: "error", code: fields.error, text };
    }
    if (fields.cal === "ok" || fields.cal === "reset") {
      return { type: "cal", status: fields.cal, text };
    }
    if (!("tds_signal_mv" in fields) || !("tds_ppm" in fields)) {
      return { type: "other", text };
    }
    const reading = {
      type: "reading",
      range: fields.range || "",
      curve: fields.curve || "",
      cal: fields.cal || "",
      id: fields.id || "",
    };
    for (const key of NUMERIC_FIELDS) {
      if (key in fields) {
        const value = Number(fields[key]);
        if (!Number.isFinite(value)) {
          return { type: "other", text };
        }
        reading[key] = value;
      }
    }
    reading.mv = reading.tds_signal_mv;
    reading.ppm = reading.tds_ppm;
    return reading;
  }

  function mean(values) {
    return values.reduce((sum, v) => sum + v, 0) / values.length;
  }

  function standardDeviation(values) {
    if (values.length < 2) {
      return 0;
    }
    const m = mean(values);
    return Math.sqrt(values.reduce((sum, v) => sum + (v - m) ** 2, 0) / (values.length - 1));
  }

  /**
   * Tóm tắt các lần đo gần nhất. Ổn định khi đủ mẫu, đầu dò ngập nước (range=direct)
   * và biên độ ppm không quá max(0,2 ppm; 2 % giá trị).
   */
  function summarize(readings, windowSize = STABLE_WINDOW) {
    const recent = readings.slice(-windowSize);
    if (recent.length === 0) {
      return null;
    }
    const ppms = recent.map((r) => r.ppm);
    const mvs = recent.map((r) => r.mv);
    const ppmMean = mean(ppms);
    const spread = Math.max(...ppms) - Math.min(...ppms);
    const allWet = recent.every((r) => r.range === "direct" || r.range === "");
    const tolerance = Math.max(STABLE_ABS_PPM, STABLE_REL * Math.abs(ppmMean));
    return {
      count: recent.length,
      ppmMean,
      ppmSd: standardDeviation(ppms),
      ppmSpread: spread,
      mvMean: mean(mvs),
      isStable: recent.length >= windowSize && allWet && spread <= tolerance,
      isWet: allWet,
      last: recent[recent.length - 1],
    };
  }

  /** Kiểm tra số người dùng nhập từ bút đo. Chấp nhận cả dấu phẩy thập phân. */
  function parsePenPpm(text) {
    const normalized = String(text).trim().replace(",", ".");
    if (!/^\d+(\.\d+)?$/.test(normalized)) {
      return { ok: false, message: "Nhập số ppm của bút đo, ví dụ 12 hoặc 12,5" };
    }
    const value = Number(normalized);
    if (value > 2000) {
      return { ok: false, message: "Số quá lớn, kiểm tra lại số trên bút đo" };
    }
    return { ok: true, value };
  }

  function round(value, digits) {
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
  }

  /** Tạo bản ghi bất biến từ tóm tắt hiện tại và số của bút đo. */
  function buildRecord({ summary, penPpm, note, now, sequence }) {
    const diff = summary.ppmMean - penPpm;
    const last = summary.last;
    return Object.freeze({
      seq: sequence,
      time: now.toISOString(),
      deviceId: last.id || "",
      cal: last.cal || "",
      scale: Number.isFinite(last.k) ? last.k : Number.isFinite(last.scale) ? last.scale : null,
      curve: last.curve || "",
      mv: round(summary.mvMean, 1),
      devicePpm: round(summary.ppmMean, 2),
      devicePpmSd: round(summary.ppmSd, 3),
      penPpm: round(penPpm, 2),
      diffPpm: round(diff, 2),
      diffPercent: penPpm > 0 ? round((diff / penPpm) * 100, 1) : null,
      samples: summary.count,
      stable: summary.isStable,
      note: String(note || "").trim(),
    });
  }

  /** Thống kê chênh lệch máy − bút cho phần tổng kết. */
  function diffStats(records) {
    if (records.length === 0) {
      return null;
    }
    const diffs = records.map((r) => r.diffPpm);
    const absDiffs = diffs.map(Math.abs);
    return {
      count: records.length,
      meanDiff: round(mean(diffs), 2),
      maxAbsDiff: round(Math.max(...absDiffs), 2),
    };
  }

  const CSV_COLUMNS = [
    ["seq", "STT"],
    ["time", "Thoi gian (UTC)"],
    ["deviceId", "Ma mach"],
    ["cal", "Hieu chinh"],
    ["curve", "Duong cong"],
    ["scale", "He so (k)"],
    ["mv", "mV"],
    ["devicePpm", "TDS may (ppm)"],
    ["devicePpmSd", "Do lech chuan may (ppm)"],
    ["penPpm", "TDS but (ppm)"],
    ["diffPpm", "Chenh lech (ppm)"],
    ["diffPercent", "Chenh lech (%)"],
    ["samples", "So lan do"],
    ["stable", "On dinh"],
    ["note", "Ghi chu"],
  ];

  function csvCell(value) {
    if (value === null || value === undefined) {
      return "";
    }
    const text = typeof value === "boolean" ? (value ? "co" : "khong") : String(value);
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function rowUnix(row) {
    const unix = Number(row && row.unix);
    const received = Number(row && row.received);
    if (Number.isFinite(unix) && unix >= 1700000000) {
      return unix;
    }
    if (Number.isFinite(received) && received >= 1700000000) {
      return received;
    }
    return 0;
  }

  function formatGmt7(unix) {
    if (!unix) {
      return "";
    }
    return new Date((unix + 7 * 3600) * 1000).toISOString().slice(0, 19).replace("T", " ");
  }

  /** CSV số đo đã lưu: UTF-8 có BOM, giờ GMT+7, dấu phẩy, dấu chấm thập phân. */
  function storedToCsv(rows) {
    const header = "seq,unix,thoi_gian_gmt7,thoi_gian_utc,mv,ppm,range";
    const lines = rows.map((row) => {
      const unix = rowUnix(row);
      const iso = unix ? new Date(unix * 1000).toISOString() : "";
      return [row.seq, unix || "", formatGmt7(unix), iso, row.mv, Number(row.ppm).toFixed(2), row.range || ""].join(",");
    });
    return "﻿" + [header, ...lines].join("\r\n") + "\r\n";
  }

  /** CSV UTF-8 có BOM, dấu phẩy phân cách, dấu chấm thập phân (để gửi lại hiệu chỉnh). */
  function toCsv(records) {
    const header = CSV_COLUMNS.map(([, label]) => label).join(",");
    const rows = records.map((record) =>
      CSV_COLUMNS.map(([key]) => csvCell(record[key])).join(",")
    );
    return "﻿" + [header, ...rows].join("\r\n") + "\r\n";
  }

  return Object.freeze({
    STABLE_WINDOW,
    parseLine,
    summarize,
    parsePenPpm,
    buildRecord,
    diffStats,
    toCsv,
    storedToCsv,
  });
});
