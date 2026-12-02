/*
 * Biểu đồ canvas tối giản, không cần thư viện ngoài (chạy được khi không có mạng).
 * Màu lấy từ biến CSS để theo giao diện sáng/tối.
 */
(function (root) {
  "use strict";

  const PADDING = { top: 16, right: 18, bottom: 44, left: 56 };
  const TICK_COUNT = 5;
  const POINT_RADIUS = 4.5;

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  /** Chuẩn bị canvas theo kích thước hiển thị và mật độ điểm ảnh. */
  function prepare(canvas) {
    const ratio = window.devicePixelRatio || 1;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    return { ctx, width, height };
  }

  /** Bước chia trục "đẹp" (1, 2, 5 × 10^n). */
  function niceStep(span) {
    const raw = span / TICK_COUNT;
    const magnitude = 10 ** Math.floor(Math.log10(raw));
    const residual = raw / magnitude;
    const nice = residual > 5 ? 10 : residual > 2 ? 5 : residual > 1 ? 2 : 1;
    return nice * magnitude;
  }

  function niceRange(min, max) {
    const span = max - min || Math.abs(max) || 1;
    const step = niceStep(span);
    return { min: Math.floor(min / step) * step, max: Math.ceil(max / step) * step, step };
  }

  function formatTick(value, step) {
    const digits = step >= 1 ? 0 : Math.min(3, Math.ceil(-Math.log10(step)));
    return value.toFixed(digits).replace(".", ",");
  }

  function drawAxes(ctx, area, xRange, yRange, labels) {
    const grid = cssVar("--chart-grid");
    const muted = cssVar("--ink-muted");
    ctx.font = `12px ${cssVar("--font-ui")}`;
    ctx.lineWidth = 1;

    ctx.fillStyle = muted;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let y = yRange.min; y <= yRange.max + yRange.step / 2; y += yRange.step) {
      const py = area.toY(y);
      ctx.strokeStyle = grid;
      ctx.beginPath();
      ctx.moveTo(area.left, py);
      ctx.lineTo(area.right, py);
      ctx.stroke();
      ctx.fillText(formatTick(y, yRange.step), area.left - 8, py);
    }

    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (let x = xRange.min; x <= xRange.max + xRange.step / 2; x += xRange.step) {
      ctx.fillText(formatTick(x, xRange.step), area.toX(x), area.bottom + 6);
    }

    ctx.fillText(labels.x, (area.left + area.right) / 2, area.bottom + 24);
    ctx.save();
    ctx.translate(14, (area.top + area.bottom) / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textBaseline = "middle";
    ctx.fillText(labels.y, 0, 0);
    ctx.restore();
  }

  function drawEmpty(ctx, width, height, message) {
    ctx.fillStyle = cssVar("--ink-muted");
    ctx.font = `14px ${cssVar("--font-ui")}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(message, width / 2, height / 2);
  }

  function buildArea(width, height, xRange, yRange) {
    const left = PADDING.left;
    const right = width - PADDING.right;
    const top = PADDING.top;
    const bottom = height - PADDING.bottom;
    return {
      left, right, top, bottom,
      toX: (x) => left + ((x - xRange.min) / (xRange.max - xRange.min)) * (right - left),
      toY: (y) => bottom - ((y - yRange.min) / (yRange.max - yRange.min)) * (bottom - top),
    };
  }

  /**
   * Biểu đồ điểm.
   * @param {HTMLCanvasElement} canvas
   * @param {{points: {x:number,y:number,highlight?:boolean}[], xLabel:string, yLabel:string,
   *          reference: "identity"|"zero", emptyMessage:string, colorFor?: (p)=>string}} options
   */
  function scatter(canvas, options) {
    const { ctx, width, height } = prepare(canvas);
    const { points } = options;
    if (points.length === 0) {
      drawEmpty(ctx, width, height, options.emptyMessage);
      return;
    }
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    let xRange;
    let yRange;
    if (options.reference === "identity") {
      const all = [0, ...xs, ...ys];
      const shared = niceRange(Math.min(...all), Math.max(...all));
      xRange = shared;
      yRange = shared;
    } else {
      xRange = niceRange(Math.min(0, ...xs), Math.max(...xs));
      const extent = Math.max(0.5, ...ys.map(Math.abs));
      yRange = niceRange(-extent, extent);
    }
    const area = buildArea(width, height, xRange, yRange);
    drawAxes(ctx, area, xRange, yRange, { x: options.xLabel, y: options.yLabel });

    ctx.strokeStyle = cssVar("--chart-reference");
    ctx.setLineDash([5, 4]);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    if (options.reference === "identity") {
      ctx.moveTo(area.toX(xRange.min), area.toY(xRange.min));
      ctx.lineTo(area.toX(xRange.max), area.toY(xRange.max));
    } else {
      ctx.moveTo(area.left, area.toY(0));
      ctx.lineTo(area.right, area.toY(0));
    }
    ctx.stroke();
    ctx.setLineDash([]);

    const surface = cssVar("--surface");
    for (const point of points) {
      ctx.beginPath();
      ctx.arc(area.toX(point.x), area.toY(point.y), POINT_RADIUS, 0, Math.PI * 2);
      ctx.fillStyle = options.colorFor ? options.colorFor(point) : cssVar("--accent");
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = surface;
      ctx.stroke();
    }
  }

  /** Đường nhỏ thể hiện xu hướng các lần đo gần nhất. */
  function sparkline(canvas, values) {
    const { ctx, width, height } = prepare(canvas);
    if (values.length < 2) {
      return;
    }
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || 1;
    const inset = 3;
    ctx.strokeStyle = cssVar("--accent");
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    ctx.beginPath();
    values.forEach((value, index) => {
      const x = inset + (index / (values.length - 1)) * (width - inset * 2);
      const y = height - inset - ((value - min) / span) * (height - inset * 2);
      if (index === 0) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, y);
      }
    });
    ctx.stroke();
  }

  /**
   * Đường theo thời gian.
   * @param {HTMLCanvasElement} canvas
   * @param {{points: {x:number,y:number}[], xLabel:string, yLabel:string, emptyMessage:string}} options
   */
  function line(canvas, options) {
    const { ctx, width, height } = prepare(canvas);
    const points = options.points;
    if (points.length === 0) {
      drawEmpty(ctx, width, height, options.emptyMessage);
      return;
    }
    const drawn = points.length > 800
      ? points.filter((_, index) => index % Math.ceil(points.length / 800) === 0 || index === points.length - 1)
      : points;
    const xs = drawn.map((p) => p.x);
    const ys = drawn.map((p) => p.y);
    const xPad = Math.max((Math.max(...xs) - Math.min(...xs)) * 0.02, 0.01);
    const yPad = Math.max((Math.max(...ys) - Math.min(...ys)) * 0.08, 0.05);
    const yFloor = Math.min(...ys) >= 0 ? 0 : Math.min(...ys) - yPad;
    const xRange = niceRange(Math.min(...xs) - xPad, Math.max(...xs) + xPad);
    const yRange = niceRange(yFloor, Math.max(...ys) + yPad);
    const area = buildArea(width, height, xRange, yRange);
    drawAxes(ctx, area, xRange, yRange, { x: options.xLabel, y: options.yLabel });
    ctx.strokeStyle = cssVar("--accent");
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    ctx.beginPath();
    drawn.forEach((point, index) => {
      const x = area.toX(point.x);
      const y = area.toY(point.y);
      if (index === 0) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, y);
      }
    });
    ctx.stroke();
  }

  root.TdsChart = Object.freeze({ scatter, sparkline, line });
})(window);
