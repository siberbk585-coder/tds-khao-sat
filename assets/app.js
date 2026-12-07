/* Điều khiển giao diện phần mềm khảo sát TDS. Logic thuần nằm trong tds-core.js. */
(function () {
  "use strict";

  const { parseLine, summarize, parsePenPpm, buildRecord, diffStats, toCsv, storedToCsv } = window.TdsCore;
  const STORAGE_KEY = "tds-khao-sat.records.v1";
  const MAX_READINGS = 240;
  const SPARK_POINTS = 60;
  const STALE_MS = 3500;
  const RESIZE_DEBOUNCE_MS = 120;

  const $ = (id) => document.getElementById(id);
  const el = {
    connStatus: $("conn-status"), deviceMeta: $("device-meta"), connect: $("connect"),
    connectAll: $("connect-all"), unsupported: $("unsupported"), ppm: $("ppm"), mv: $("mv"),
    stability: $("stability"), spark: $("spark"), form: $("record-form"), pen: $("pen"),
    note: $("note"), formMessage: $("form-message"), stats: $("stats"),
    connectBle: $("connect-ble"), connectWifi: $("connect-wifi"), pullLog: $("pull-log"),
    clearLog: $("clear-log"),
    chartHistory: $("chart-history"), historyCaption: $("history-caption"),
    recentBody: $("recent-body"),
    chartCompare: $("chart-compare"), chartDiff: $("chart-diff"), count: $("record-count"),
    body: $("records-body"), empty: $("records-empty"), exportCsv: $("export-csv"),
    exportPng: $("export-png"), clearAll: $("clear-all"),
  };

  let readings = [];
  let records = loadRecords();
  let lastReadingAt = 0;
  let isConnected = false;
  let pendingUnstable = false;
  let sourceKind = "usb";
  let logCollect = null;
  let logTimer = null;
  let storedRows = [];
  let chartSource = "board";
  let onlineRow = null;
  let waitingAfterClear = false;
  let cloudLive = false;
  let lastCloudDevice = "";
  try {
    lastCloudDevice = localStorage.getItem("tds-khao-sat.device") || "";
  } catch (error) {
    lastCloudDevice = "";
  }
  const CLOUD_API = "https://dqa-karofi.io.vn/tds/api";

  const STATUS_TEXT = {
    idle: "Chưa nối mạch", connected: "Đã nối mạch", online: "Trực tuyến", lost: "Mất kết nối",
    error: "Lỗi kết nối", warning: "Nhiễu đường truyền", unsupported: "Trình duyệt không hỗ trợ",
  };
  const FIRMWARE_ERRORS = {
    ads1115_not_found: "Mạch không thấy ADS1115",
    cal_out_of_range: "Hiệu chỉnh bị từ chối: số chuẩn lệch quá xa",
  };

  function fmt(value, digits) {
    // Không gom nhóm hàng nghìn: "2.489" kiểu Việt dễ bị đọc nhầm là số thập phân.
    return value.toLocaleString("vi-VN", {
      minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false,
    });
  }

  function fmtSigned(value, digits) {
    return (value > 0 ? "+" : "") + fmt(value, digits);
  }

  function fmtTime(iso) {
    return new Date(iso).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  }

  function clockUnix(row) {
    const now = Date.now() / 1000;
    const unix = Number(row && row.unix);
    const received = Number(row && row.received);
    if (Number.isFinite(unix) && unix >= 1700000000 && Math.abs(now - unix) <= 2 * 24 * 3600) {
      return unix;
    }
    if (Number.isFinite(received) && received >= 1700000000) {
      return received;
    }
    if (Number.isFinite(unix) && unix >= 1700000000) {
      return unix;
    }
    return 0;
  }

  function fmtGmt7(unix) {
    const seconds = Number(unix);
    if (!Number.isFinite(seconds) || seconds < 1700000000) {
      return "—";
    }
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Ho_Chi_Minh",
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(new Date(seconds * 1000));
    const get = (type) => (parts.find((part) => part.type === type) || {}).value || "";
    return `${get("hour")}:${get("minute")}:${get("second")} ${get("day")}/${get("month")}/${get("year")}`;
  }

  function renderRecent(rows) {
    if (!el.recentBody) {
      return;
    }
    const latest = (rows || []).slice(-5).reverse();
    if (latest.length === 0) {
      el.recentBody.innerHTML = "<tr><td colspan=\"3\">Chưa có số đo</td></tr>";
      return;
    }
    el.recentBody.innerHTML = latest.map((row) => {
      const ppm = Number(row.ppm);
      const mv = Number(row.mv);
      const ppmText = Number.isFinite(ppm) ? fmt(ppm, ppm < 10 ? 2 : 1) : "—";
      const mvText = Number.isFinite(mv) ? fmt(mv, 0) : "—";
      return `<tr><td>${fmtGmt7(clockUnix(row))}</td><td class="num">${ppmText}</td><td class="num">${mvText}</td></tr>`;
    }).join("");
  }

  // ---------- Lưu trữ trong trình duyệt ----------

  function isValidRecord(r) {
    return r && typeof r === "object" && Number.isFinite(r.seq) && Number.isFinite(r.penPpm) &&
      Number.isFinite(r.devicePpm) && Number.isFinite(r.diffPpm) && typeof r.time === "string";
  }

  function loadRecords() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
      return Array.isArray(parsed) ? parsed.filter(isValidRecord).map(Object.freeze) : [];
    } catch (error) {
      return [];
    }
  }

  function saveRecords(next) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      return true;
    } catch (error) {
      showFormMessage("Không lưu được vào máy — hãy xuất CSV ngay để khỏi mất dữ liệu", "error");
      return false;
    }
  }

  function setRecords(next) {
    records = next;
    saveRecords(next);
    renderRecords();
    renderCharts();
  }

  // ---------- Kết nối ----------

  function setStatus(kind, detail) {
    isConnected = kind === "connected";
    el.connStatus.dataset.state = kind;
    el.connStatus.textContent = detail ? `${STATUS_TEXT[kind] || kind} · ${detail}` : STATUS_TEXT[kind] || kind;
    el.connect.textContent = isConnected && sourceKind === "usb" ? "Đổi cổng" : "Kết nối USB";
    el.pullLog.disabled = false;
    el.clearLog.disabled = false;
    if (kind === "unsupported") {
      el.unsupported.hidden = false;
      el.connect.disabled = true;
    }
    if (!isConnected) {
      renderReadout();
    }
  }

  function finishStoredLog(rows) {
    clearTimeout(logTimer);
    logCollect = null;
    el.pullLog.disabled = !isConnected;
    if (!rows || rows.length === 0) {
      showFormMessage("Mạch chưa lưu số đo nào", "error");
      return;
    }
    const id = (readings.find((r) => r.id) || {}).id || "mach";
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
    download(new Blob([storedToCsv(rows)], { type: "text/csv;charset=utf-8" }), `so-do-mach_${id}_${stamp}.csv`);
    showFormMessage(`Đã tải ${rows.length} số đo từ bộ nhớ mạch`, "ok");
    storedRows = rows;
    chartSource = "board";
    renderHistory();
  }

  /** Trục thời gian: boot_ms nếu có, không thì mỗi số cũ cách nhau 1 giây. */
  function historyPoints(rows) {
    let seconds = 0;
    let previous = null;
    return rows.map((row) => {
      if (previous) {
        if (row.bootMs && previous.bootMs && row.bootMs >= previous.bootMs) {
          seconds += (row.bootMs - previous.bootMs) / 1000;
        } else if (!row.bootMs && !previous.bootMs) {
          seconds += Math.max(1, row.seq - previous.seq);
        } else {
          seconds += 10;
        }
      }
      previous = row;
      return { x: seconds / 60, y: row.ppm };
    });
  }

  function renderHistory() {
    const points = historyPoints(storedRows);
    TdsChart.line(el.chartHistory, {
      points,
      xLabel: "Phút",
      yLabel: "TDS (ppm)",
      emptyMessage: "Chưa có số đo trong mạch",
    });
    renderRecent(storedRows);
    updateExportButtons();
    if (storedRows.length === 0) {
      el.historyCaption.textContent = "TDS theo thời gian, lấy từ bộ nhớ mạch.";
      return;
    }
    const minutes = points.length ? points[points.length - 1].x : 0;
    const where = chartSource === "server" ? "trên máy chủ" : "đã lưu";
    const lastClock = fmtGmt7(clockUnix(storedRows[storedRows.length - 1]));
    const clock = lastClock === "—" ? "" : ` · GMT+7 ${lastClock}`;
    el.historyCaption.textContent = `${storedRows.length} số ${where}, khoảng ${fmt(minutes, minutes < 10 ? 1 : 0)} phút${clock}.`;
  }

  function markCloudDevice(id) {
    if (!id) {
      return;
    }
    lastCloudDevice = id;
    try {
      localStorage.setItem("tds-khao-sat.device", id);
    } catch (error) {
      // Trình duyệt chặn lưu cục bộ thì vẫn hiện trạng thái trực tuyến.
    }
  }

  function showCloudWaiting(message) {
    if (isConnected) {
      return;
    }
    el.connStatus.dataset.state = "online";
    el.connStatus.textContent = lastCloudDevice ? `Trực tuyến · mạch ${lastCloudDevice}` : "Trực tuyến";
    el.ppm.textContent = "—";
    el.mv.textContent = "—";
    setStability("waiting", message);
  }

  function showOnlineReadout() {
    if (!onlineRow || isConnected) {
      return;
    }
    const ppm = Number(onlineRow.ppm);
    const mv = Number(onlineRow.mv);
    el.ppm.textContent = Number.isFinite(ppm) ? fmt(ppm, ppm < 10 ? 2 : 1) : "—";
    el.mv.textContent = Number.isFinite(mv) ? fmt(mv, 0) : "—";
    el.deviceMeta.textContent = onlineRow.device ? `Mạch ${onlineRow.device} · số từ máy chủ` : "Số từ máy chủ";
    el.connStatus.dataset.state = "online";
    el.connStatus.textContent = onlineRow.device ? `Trực tuyến · mạch ${onlineRow.device}` : "Trực tuyến";
    setStability("stable", "Số mới nhất từ máy chủ");
  }

  function handleLine(line) {
    const parsed = parseLine(line);
    if (parsed.type === "log_cleared") {
      storedRows = [];
      chartSource = "board";
      onlineRow = null;
      logCollect = null;
      try {
        localStorage.setItem("tds-khao-sat.log-cleared", "1");
      } catch (error) {
        // Trình duyệt chặn lưu cục bộ thì đường trên màn hình vẫn được xóa.
      }
      renderHistory();
      renderRecent([]);
      showFormMessage("Đã xóa số đo trong bộ nhớ mạch", "ok");
      return;
    }
    if (parsed.type === "log_begin") {
      logCollect = [];
      clearTimeout(logTimer);
      logTimer = setTimeout(() => {
        logCollect = null;
        el.pullLog.disabled = !isConnected;
        showFormMessage("Tải số trong mạch bị đứt — bấm lại", "error");
      }, 120000);
      showFormMessage(`Đang tải ${parsed.count} số đo từ mạch…`, "ok");
      return;
    }
    if (parsed.type === "stored") {
      if (logCollect) {
        logCollect.push(parsed);
      }
      return;
    }
    if (parsed.type === "log_end") {
      finishStoredLog(logCollect || []);
      return;
    }
    if (parsed.type === "reading") {
      readings = [...readings.slice(-(MAX_READINGS - 1)), parsed];
      lastReadingAt = Date.now();
      renderReadout();
    } else if (parsed.type === "error") {
      if (parsed.code === "log_busy") {
        showFormMessage("Mạch đang gửi số, bấm xóa lại lần nữa", "error");
        return;
      }
      setStability("fault", FIRMWARE_ERRORS[parsed.code] || `Lỗi mạch: ${parsed.code}`);
    }
  }

  // ---------- Số đo ----------

  function setStability(state, text) {
    el.stability.dataset.state = state;
    el.stability.textContent = text;
  }

  function describeDevice(reading) {
    if (reading.curve) {
      const k = Number.isFinite(reading.k) ? ` · k ${fmt(reading.k, 3)}` : "";
      return `Mạch ${reading.id} · đường cong ${reading.curve}${k}${reading.cal === "user" ? " (đã hiệu chỉnh)" : ""}`;
    }
    return `Mạch ${reading.id} · ${reading.cal === "user" ? "đã hiệu chỉnh" : "chưa hiệu chỉnh"}`;
  }

  function renderReadout() {
    const summary = summarize(readings);
    const isFresh = Date.now() - lastReadingAt < STALE_MS;
    if (!summary || !isConnected || !isFresh) {
      if (!isConnected && onlineRow) {
        showOnlineReadout();
        return;
      }
      if (!isConnected && cloudLive) {
        showCloudWaiting(waitingAfterClear ? "Đã xóa. Chờ mạch gửi số mới" : "Chờ mạch gửi số");
        renderRecent(storedRows);
        return;
      }
      el.ppm.textContent = "—";
      el.mv.textContent = "—";
      setStability("waiting", isConnected ? "Chưa nhận được số đo" : "Chờ nối mạch");
      renderRecent(storedRows);
      return;
    }
    const last = summary.last;
    el.mv.textContent = fmt(last.mv, 0);
    el.deviceMeta.textContent = last.id ? describeDevice(last) : "";
    if (last.range === "open") {
      el.ppm.textContent = "< 2";
      setStability("dry", "Đầu dò khô hoặc nước quá tinh khiết");
    } else if (last.range === "short") {
      el.ppm.textContent = "—";
      setStability("fault", "Hai chân đầu dò bị chập");
    } else {
      el.ppm.textContent = fmt(last.ppm, last.ppm < 10 ? 2 : 1);
      setStability(summary.isStable ? "stable" : "settling", summary.isStable ? "Đã ổn định" : "Đang dao động…");
    }
    TdsChart.sparkline(el.spark, readings.slice(-SPARK_POINTS).map((r) => r.ppm));
  }

  // ---------- Ghi mẫu ----------

  function showFormMessage(text, kind) {
    el.formMessage.textContent = text;
    el.formMessage.dataset.kind = kind;
  }

  function nextSequence() {
    return records.reduce((max, r) => Math.max(max, r.seq), 0) + 1;
  }

  function handleSubmit(event) {
    event.preventDefault();
    const pen = parsePenPpm(el.pen.value);
    el.pen.setAttribute("aria-invalid", String(!pen.ok));
    if (!pen.ok) {
      showFormMessage(pen.message, "error");
      el.pen.focus();
      return;
    }
    const summary = summarize(readings);
    if (!summary || !isConnected || Date.now() - lastReadingAt >= STALE_MS) {
      showFormMessage("Chưa có số đo từ mạch — kiểm tra kết nối", "error");
      return;
    }
    if (!summary.isWet) {
      showFormMessage("Đầu dò chưa ngập nước, không ghi được", "error");
      return;
    }
    if (!summary.isStable && !pendingUnstable) {
      pendingUnstable = true;
      showFormMessage("Số đo chưa ổn định. Bấm Ghi mẫu lần nữa nếu vẫn muốn ghi.", "error");
      return;
    }
    pendingUnstable = false;
    const record = buildRecord({
      summary, penPpm: pen.value, note: el.note.value, now: new Date(), sequence: nextSequence(),
    });
    setRecords([...records, record]);
    el.pen.value = "";
    el.pen.focus();
    showFormMessage(`Đã ghi mẫu #${record.seq}: mạch ${fmt(record.devicePpm, 2)} · bút ${fmt(record.penPpm, 2)} ppm`, "ok");
  }

  function deleteRecord(seq) {
    if (window.confirm(`Xoá mẫu #${seq}?`)) {
      setRecords(records.filter((r) => r.seq !== seq));
    }
  }

  // ---------- Bảng và biểu đồ ----------

  function cell(text, className) {
    const td = document.createElement("td");
    td.textContent = text;
    if (className) {
      td.className = className;
    }
    return td;
  }

  function renderRecords() {
    el.count.textContent = String(records.length);
    el.empty.hidden = records.length > 0;
    const rows = [...records].reverse().map((r) => {
      const tr = document.createElement("tr");
      if (!r.stable) {
        tr.className = "unstable";
        tr.title = "Ghi khi số đo chưa ổn định";
      }
      const diffClass = r.diffPpm > 0 ? "num diff-over" : r.diffPpm < 0 ? "num diff-under" : "num";
      const del = document.createElement("button");
      del.type = "button";
      del.className = "row-delete";
      del.textContent = "×";
      del.setAttribute("aria-label", `Xoá mẫu ${r.seq}`);
      del.addEventListener("click", () => deleteRecord(r.seq));
      const delCell = document.createElement("td");
      delCell.append(del);
      tr.append(
        cell(String(r.seq)), cell(fmtTime(r.time)), cell(fmt(r.devicePpm, 2), "num"),
        cell(fmt(r.penPpm, 2), "num"), cell(fmtSigned(r.diffPpm, 2), diffClass),
        cell(Number.isFinite(r.mv) ? fmt(r.mv, 0) : "", "num"), cell(r.note || "", "note"), delCell
      );
      return tr;
    });
    el.body.replaceChildren(...rows);
    updateExportButtons();
  }

  function updateExportButtons() {
    const hasSeries = storedRows.length > 0;
    const hasCompare = records.length > 0;
    el.exportCsv.disabled = !hasSeries && !hasCompare;
    el.exportPng.disabled = !hasSeries && !hasCompare;
    el.clearAll.disabled = !hasCompare;
  }

  function renderCharts() {
    const css = getComputedStyle(document.documentElement);
    const over = css.getPropertyValue("--chart-over").trim();
    const under = css.getPropertyValue("--chart-under").trim();
    const empty = "Chưa có mẫu";
    TdsChart.scatter(el.chartCompare, {
      points: records.map((r) => ({ x: r.penPpm, y: r.devicePpm })),
      xLabel: "Bút đo (ppm)", yLabel: "Mạch (ppm)", reference: "identity", emptyMessage: empty,
    });
    renderHistory();
    TdsChart.scatter(el.chartDiff, {
      points: records.map((r) => ({ x: r.penPpm, y: r.diffPpm })),
      xLabel: "Bút đo (ppm)", yLabel: "Mạch − bút (ppm)", reference: "zero", emptyMessage: empty,
      colorFor: (p) => (p.y >= 0 ? over : under),
    });
    const stats = diffStats(records);
    el.stats.innerHTML = "";
    if (stats) {
      const parts = [
        ["Số mẫu", String(stats.count)],
        ["Lệch TB", `${fmtSigned(stats.meanDiff, 2)} ppm`],
        ["Lệch lớn nhất", `${fmt(stats.maxAbsDiff, 2)} ppm`],
      ];
      parts.forEach(([label, value], index) => {
        if (index > 0) {
          el.stats.append(" · ");
        }
        const strong = document.createElement("strong");
        strong.textContent = value;
        el.stats.append(`${label} `, strong);
      });
    }
  }

  // ---------- Xuất file ----------

  function fileStamp() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  }

  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportCsv() {
    const stamp = fileStamp();
    const id = (onlineRow && onlineRow.device) || (storedRows[0] && storedRows[0].device) || "mach";
    if (storedRows.length > 0) {
      download(new Blob([storedToCsv(storedRows)], { type: "text/csv;charset=utf-8" }), `so-do-tds_${id}_${stamp}.csv`);
    }
    if (records.length > 0) {
      const compareId = (records.find((r) => r.deviceId) || {}).deviceId || id;
      download(new Blob([toCsv(records)], { type: "text/csv;charset=utf-8" }), `khao-sat-tds_${compareId}_${stamp}.csv`);
    }
    if (storedRows.length === 0 && records.length === 0) {
      showFormMessage("Chưa có số để xuất", "error");
    }
  }

  function exportPng() {
    const sources = [el.chartHistory, el.chartCompare, el.chartDiff];
    const gap = 24;
    const out = document.createElement("canvas");
    out.width = Math.max(...sources.map((c) => c.width));
    out.height = sources.reduce((sum, c) => sum + c.height, 0) + gap;
    const ctx = out.getContext("2d");
    ctx.fillStyle = getComputedStyle(document.body).backgroundColor;
    ctx.fillRect(0, 0, out.width, out.height);
    let y = 0;
    for (const canvas of sources) {
      ctx.drawImage(canvas, 0, y);
      y += canvas.height + gap;
    }
    const pngId = (onlineRow && onlineRow.device) || (records.find((r) => r.deviceId) || {}).deviceId || "mach";
    out.toBlob((blob) => blob && download(blob, `bieu-do-tds_${pngId}_${fileStamp()}.png`), "image/png");
  }

  function clearAll() {
    const message = `Xoá hết ${records.length} mẫu? Nếu chưa gửi, hãy bấm "Xuất file CSV" trước.`;
    if (window.confirm(message)) {
      setRecords([]);
      showFormMessage("", "ok");
    }
  }

  // ---------- Khởi động ----------

  function debounce(fn, ms) {
    let timer = null;
    return () => {
      clearTimeout(timer);
      timer = setTimeout(fn, ms);
    };
  }

  const isDemo = new URLSearchParams(location.search).has("demo");
  const handlers = { onLine: handleLine, onStatus: setStatus };
  const usbSource = (isDemo ? TdsSerial.createDemoSource : TdsSerial.createSerialSource)(handlers);
  const bleSource = TdsLink.createBluetoothSource(handlers);
  const wifiSource = TdsLink.createWifiSource(handlers);
  let source = usbSource;

  async function connectKind(kind, next, connectArg) {
    await usbSource.close();
    await bleSource.close();
    await wifiSource.close();
    source = next;
    sourceKind = kind;
    const ok = await next.connect(connectArg);
    if (ok && next.send) {
      const unix = Math.floor(Date.now() / 1000);
      await next.send(`time ${unix}\n`);
    }
  }

  async function pullStoredLog() {
    if (!isConnected && storedRows.length > 0) {
      finishStoredLog(storedRows);
      return;
    }
    if (!isConnected) {
      showFormMessage("Chưa có số trên máy chủ và chưa nối mạch", "error");
      return;
    }
    el.pullLog.disabled = true;
    try {
      if (source.pullLog) {
        const text = await source.pullLog();
        text.split("\n").forEach((item) => {
          if (item.trim()) {
            handleLine(item);
          }
        });
        el.pullLog.disabled = !isConnected;
        return;
      }
      if (!source.send) {
        showFormMessage("Cách kết nối này chưa tải được số đã lưu", "error");
        return;
      }
      const sent = await source.send("log\n");
      if (!sent) {
        showFormMessage("Không gửi được lệnh tải số đo", "error");
        el.pullLog.disabled = !isConnected;
      }
    } catch (error) {
      showFormMessage("Không tải được số trong mạch", "error");
      el.pullLog.disabled = !isConnected;
    }
  }

  el.connect.addEventListener("click", () => connectKind("usb", usbSource, false));
  el.connectAll.addEventListener("click", () => connectKind("usb", usbSource, true));
  el.connectBle.addEventListener("click", () => connectKind("ble", bleSource));
  el.connectWifi.addEventListener("click", () => connectKind("wifi", wifiSource));
  el.pullLog.addEventListener("click", pullStoredLog);
  async function clearOnline() {
    const device = (onlineRow && onlineRow.device) || (storedRows[0] && storedRows[0].device) || lastCloudDevice || "";
    if (!device) {
      showFormMessage("Chưa có mã mạch trên máy chủ để xóa", "error");
      return false;
    }
    const pin = window.prompt("Mã xóa trực tuyến (không cần USB):");
    if (pin == null) {
      return false;
    }
    const response = await fetch(`${CLOUD_API}/clear`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: device, pin: String(pin).trim() }),
    });
    if (!response.ok) {
      showFormMessage("Mã xóa không đúng hoặc máy chủ từ chối", "error");
      return false;
    }
    storedRows = [];
    onlineRow = null;
    chartSource = "server";
    waitingAfterClear = true;
    cloudLive = true;
    markCloudDevice(device);
    showCloudWaiting("Đã xóa. Chờ mạch gửi số mới");
    renderHistory();
    renderRecent([]);
    setStability("waiting", "Đã xóa. Mạch còn chạy, chờ số mới");
    showFormMessage("Đã xóa số trên máy chủ. Mạch sẽ xóa bộ nhớ khi gửi số lần sau.", "ok");
    return true;
  }

  el.clearLog.addEventListener("click", async () => {
    const count = storedRows.length;
    const message = count > 0
      ? `Xóa ${count} số đang lưu? Đường trên màn hình cũng mất. Không lấy lại được.`
      : "Xóa toàn bộ số đo? Không lấy lại được.";
    if (!window.confirm(message)) {
      return;
    }
    el.clearLog.disabled = true;
    try {
      if (!isConnected) {
        await clearOnline();
        return;
      }
      if (!source.send) {
        showFormMessage("Cách kết nối này chưa gửi được lệnh xóa", "error");
        return;
      }
      const sent = await source.send("log clear\n");
      if (!sent) {
        showFormMessage("Không gửi được lệnh xóa", "error");
      }
    } catch (error) {
      showFormMessage("Không xóa được bộ nhớ mạch", "error");
    } finally {
      el.clearLog.disabled = false;
    }
  });
  if (isDemo) {
    el.connectBle.disabled = true;
    el.connectWifi.disabled = true;
  }
  el.form.addEventListener("submit", handleSubmit);
  el.pen.addEventListener("input", () => { pendingUnstable = false; });
  el.exportCsv.addEventListener("click", exportCsv);
  el.exportPng.addEventListener("click", exportPng);
  el.clearAll.addEventListener("click", clearAll);
  window.addEventListener("resize", debounce(renderCharts, RESIZE_DEBOUNCE_MS));
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", renderCharts);
  setInterval(renderReadout, STALE_MS / 2);

  renderRecords();
  renderCharts();
  setStatus("idle", "");
  let skipSnapshot = false;
  try {
    skipSnapshot = localStorage.getItem("tds-khao-sat.log-cleared") === "1";
  } catch (error) {
    skipSnapshot = false;
  }
  function applyServerRecords(records) {
    if (logCollect || !Array.isArray(records)) {
      return;
    }
    if (records.length === 0) {
      cloudLive = true;
      chartSource = "server";
      storedRows = [];
      onlineRow = null;
      renderHistory();
      showCloudWaiting(waitingAfterClear ? "Đã xóa. Chờ mạch gửi số mới" : "Chờ mạch gửi số");
      return;
    }
    storedRows = records.map((row) => ({
      seq: row.seq,
      unix: row.unix || 0,
      received: row.received || 0,
      bootMs: row.boot_ms || row.bootMs || 0,
      mv: row.mv,
      ppm: row.ppm,
      range: row.range || "direct",
      device: row.device || "",
    }));
    chartSource = "server";
    cloudLive = true;
    waitingAfterClear = false;
    onlineRow = storedRows[storedRows.length - 1];
    markCloudDevice(onlineRow.device);
    renderHistory();
    if (!isConnected) {
      showOnlineReadout();
    }
  }

  function refreshOnline() {
    fetch(`${CLOUD_API}/history?limit=2000`, { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (data && Array.isArray(data.records)) {
          applyServerRecords(data.records);
        }
      })
      .catch(() => {});
  }

  refreshOnline();
  setInterval(refreshOnline, 10000);

  if (!skipSnapshot) {
    fetch("stored-log.json", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (chartSource === "server" || !data || !Array.isArray(data.records) || data.records.length === 0) {
          return;
        }
        storedRows = data.records;
        renderHistory();
      })
      .catch(() => {});
  }
  source.autoConnect();
})();
