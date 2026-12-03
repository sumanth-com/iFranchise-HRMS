/**
 * Official payslip PDF export — visual twin of `PayslipTemplate`.
 * Used by download API, email attachments, and storage archive.
 * Do not introduce a separate PDF layout; update this file alongside the React template.
 */

import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";

import { amountToIndianWords } from "@/lib/payroll/services/amount-in-words";
import {
  PAYSLIP_DESIGN,
  payslipHexToRgb,
} from "@/lib/payroll/services/payslip-design";
import {
  formatPayslipMonthTitle,
  formatPayslipPaymentDate,
  getPayslipFooterLines,
  getPayslipInfoRows,
  getPayslipNotes,
  getPayslipPaymentDetails,
  getPayslipSalaryRevisionRows,
} from "@/lib/payroll/services/payslip-document-helpers";
import {
  loadPayslipEdgeWavePng,
  loadPayslipWaveDecorPng,
} from "@/lib/payroll/services/payslip-pdf-decor";
import { loadPayslipBrandLogoBytes } from "@/lib/payroll/services/payslip-logo-cache";
import { resolvePayslipDisplayTotals } from "@/lib/payroll/services/payroll-utils";
import type { PayslipDetail } from "@/types/payroll";

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN = 28;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;

const TEXT = rgb(0.1, 0.12, 0.18);
const MUTED = rgb(0.39, 0.42, 0.49);
const BORDER = rgb(0.86, 0.88, 0.91);
const ROW_LINE = rgb(0.93, 0.94, 0.96);
const WHITE = rgb(1, 1, 1);
const HIGHLIGHT = rgb(0.937, 0.918, 0.988);
const PANEL = rgb(0.973, 0.969, 0.988);

const deep = payslipHexToRgb(PAYSLIP_DESIGN.purpleDeep);
const brand = payslipHexToRgb(PAYSLIP_DESIGN.purple);
const band = payslipHexToRgb(PAYSLIP_DESIGN.purpleBand);
const section = payslipHexToRgb(PAYSLIP_DESIGN.sectionTitle);

const BRAND_DEEP = rgb(deep.r, deep.g, deep.b);
const BRAND = rgb(brand.r, brand.g, brand.b);
const BRAND_BAND = rgb(band.r, band.g, band.b);
const SECTION = rgb(section.r, section.g, section.b);

type Ctx = { pdf: PDFDocument; page: PDFPage; font: PDFFont; bold: PDFFont; y: number };

function sanitizePdfText(text: string): string {
  return text
    .replace(/\u20b9/g, "Rs. ")
    .replace(/\u2212/g, "-")
    .replace(/\u00a0/g, " ")
    .replace(/\u2014/g, "-")
    .replace(/\u2013/g, "-")
    .replace(/\u00b7/g, " - ")
    .replace(/\u2022/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"');
}

function formatAmountIndian(value: number | undefined | null): string {
  const num = Number(value) || 0;
  return new Intl.NumberFormat("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(num);
}

function drawText(
  ctx: Ctx,
  text: string,
  x: number,
  y: number,
  options?: { size?: number; bold?: boolean; color?: ReturnType<typeof rgb> },
) {
  const size = options?.size ?? 8.5;
  const font = options?.bold ? ctx.bold : ctx.font;
  ctx.page.drawText(sanitizePdfText(text), {
    x,
    y,
    size,
    font,
    color: options?.color ?? TEXT,
  });
}

function drawRight(
  ctx: Ctx,
  text: string,
  rightX: number,
  y: number,
  options?: { size?: number; bold?: boolean; color?: ReturnType<typeof rgb> },
) {
  const size = options?.size ?? 8.5;
  const font = options?.bold ? ctx.bold : ctx.font;
  const safeText = sanitizePdfText(text);
  drawText(ctx, safeText, rightX - font.widthOfTextAtSize(safeText, size), y, options);
}

function measure(ctx: Ctx, text: string, size: number, bold = false): number {
  const font = bold ? ctx.bold : ctx.font;
  return font.widthOfTextAtSize(sanitizePdfText(text), size);
}

function wrapText(
  ctx: Ctx,
  text: string,
  maxWidth: number,
  size: number,
  bold = false,
): string[] {
  const safe = sanitizePdfText(text);
  const words = safe.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [""];

  const lines: string[] = [];
  let current = words[0];
  for (let i = 1; i < words.length; i++) {
    const next = `${current} ${words[i]}`;
    if (measure(ctx, next, size, bold) <= maxWidth) current = next;
    else {
      lines.push(current);
      current = words[i];
    }
  }
  lines.push(current);

  return lines.flatMap((line) => {
    if (measure(ctx, line, size, bold) <= maxWidth) return [line];
    const chunks: string[] = [];
    let chunk = "";
    for (const char of line) {
      const trial = chunk + char;
      if (measure(ctx, trial, size, bold) <= maxWidth) chunk = trial;
      else {
        if (chunk) chunks.push(chunk);
        chunk = char;
      }
    }
    if (chunk) chunks.push(chunk);
    return chunks.length ? chunks : [line];
  });
}

function drawWrapped(
  ctx: Ctx,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  options?: { size?: number; bold?: boolean; color?: ReturnType<typeof rgb>; lineHeight?: number },
): number {
  const size = options?.size ?? 8.5;
  const lineHeight = options?.lineHeight ?? size + 2.5;
  const lines = wrapText(ctx, text, maxWidth, size, options?.bold);
  lines.forEach((line, index) => {
    drawText(ctx, line, x, y - index * lineHeight, options);
  });
  return lines.length * lineHeight;
}

function sectionTitle(ctx: Ctx, title: string, y: number): number {
  drawText(ctx, title, MARGIN, y, { size: 10, bold: true, color: SECTION });
  return y - 16;
}

async function drawBandDecor(
  ctx: Ctx,
  bandBottom: number,
  bandHeight: number,
  options: { mirror?: boolean; edge: "header-bottom" | "footer-top" },
) {
  const waveWidth = Math.round(PAGE_WIDTH * 0.48);
  const waveHeight = Math.round(bandHeight);
  const edgeHeight = options.edge === "header-bottom" ? 28 : 24;

  try {
    const waveBytes = await loadPayslipWaveDecorPng({
      width: waveWidth * 2,
      height: waveHeight * 2,
      mirror: options.mirror,
    });
    const waveImage = await ctx.pdf.embedPng(waveBytes);
    ctx.page.drawImage(waveImage, {
      x: PAGE_WIDTH - waveWidth,
      y: bandBottom,
      width: waveWidth,
      height: waveHeight,
    });
  } catch {
    // Decorative only — never fail PDF generation
  }

  try {
    const edgeBytes = await loadPayslipEdgeWavePng({
      width: Math.round(PAGE_WIDTH * 2),
      height: edgeHeight * 2,
      variant: options.edge,
    });
    const edgeImage = await ctx.pdf.embedPng(edgeBytes);
    const edgeY =
      options.edge === "header-bottom"
        ? bandBottom
        : bandBottom + bandHeight - edgeHeight;
    ctx.page.drawImage(edgeImage, {
      x: 0,
      y: edgeY,
      width: PAGE_WIDTH,
      height: edgeHeight,
    });
  } catch {
    // Decorative only — never fail PDF generation
  }
}

export async function generatePayslipPdfBytes(payslip: PayslipDetail): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  const ctx: Ctx = { pdf, page, font, bold, y: PAGE_HEIGHT };

  const monthTitle = formatPayslipMonthTitle(payslip.payrollMonth);
  const paymentDate = formatPayslipPaymentDate(payslip);
  const infoRows = getPayslipInfoRows(payslip);
  const paymentDetails = getPayslipPaymentDetails(payslip);
  const notes = getPayslipNotes(payslip);
  const footer = getPayslipFooterLines(payslip);

  const { earnings, deductions, grossEarnings, totalDeductions, netPay } =
    resolvePayslipDisplayTotals({
      breakdown: payslip.breakdown,
      basicSalary: payslip.basicSalary,
      totalAllowances: payslip.totalAllowances,
      grossSalary: payslip.grossSalary,
      totalDeductions: payslip.totalDeductions,
      netSalary: payslip.netSalary,
      employmentType: payslip.employee.employmentType,
    });

  // ── Header (matches PayslipTemplate) ────────────────────────────────
  const headerH = 112;
  const headerBottom = PAGE_HEIGHT - headerH;
  ctx.page.drawRectangle({
    x: 0,
    y: headerBottom,
    width: PAGE_WIDTH,
    height: headerH,
    color: BRAND_DEEP,
  });
  ctx.page.drawRectangle({
    x: PAGE_WIDTH * 0.35,
    y: headerBottom,
    width: PAGE_WIDTH * 0.65,
    height: headerH,
    color: BRAND,
    opacity: 0.45,
  });
  await drawBandDecor(ctx, headerBottom, headerH, { edge: "header-bottom" });

  const logoBytes = await loadPayslipBrandLogoBytes();
  let textLeft = MARGIN;
  if (logoBytes) {
    try {
      let image: Awaited<ReturnType<PDFDocument["embedPng"]>>;
      try {
        image = await ctx.pdf.embedPng(logoBytes);
      } catch {
        image = await ctx.pdf.embedJpg(logoBytes);
      }
      const maxW = 40;
      const maxH = 40;
      const scale = Math.min(maxW / image.width, maxH / image.height);
      const drawW = image.width * scale;
      const drawH = image.height * scale;
      const logoX = MARGIN;
      const logoY = PAGE_HEIGHT - 54;
      ctx.page.drawImage(image, {
        x: logoX,
        y: logoY,
        width: drawW,
        height: drawH,
      });
      textLeft = MARGIN + drawW + 10;
    } catch {
      // Optional logo fallback
    }
  }

  drawText(ctx, PAYSLIP_DESIGN.brandName, textLeft, PAGE_HEIGHT - 30, {
    size: 14,
    bold: true,
    color: WHITE,
  });
  drawText(ctx, PAYSLIP_DESIGN.brandTagline, textLeft, PAGE_HEIGHT - 44, {
    size: 6.5,
    bold: true,
    color: rgb(0.92, 0.9, 1),
  });
  drawText(
    ctx,
    `Payslip no. ${payslip.payslipNumber}  /  Payment date ${paymentDate}`,
    MARGIN,
    PAGE_HEIGHT - 72,
    { size: 8, color: rgb(0.9, 0.88, 1) },
  );

  drawRight(ctx, "PAYSLIP", PAGE_WIDTH - MARGIN, PAGE_HEIGHT - 34, {
    size: 20,
    bold: true,
    color: WHITE,
  });
  drawRight(ctx, monthTitle, PAGE_WIDTH - MARGIN, PAGE_HEIGHT - 52, {
    size: 10,
    bold: true,
    color: WHITE,
  });

  let y = headerBottom - 10;

  // ── Employee information ────────────────────────────────────────────
  y = sectionTitle(ctx, "Employee information", y);

  const infoColW = CONTENT_WIDTH / 3;
  const infoPad = 8;
  const infoLabelSize = 6.5;
  const infoValueSize = 8.5;
  const infoRowTop = y + 8;
  const infoRowHeights: number[] = [];

  for (const row of infoRows) {
    const lineCounts = row.map(
      (cell) => wrapText(ctx, cell.value, infoColW - infoPad * 2, infoValueSize, true).length,
    );
    const contentH =
      8 + infoLabelSize + 4 + Math.max(...lineCounts, 1) * (infoValueSize + 2) + 8;
    infoRowHeights.push(Math.max(34, contentH));
  }

  const infoBoxH = infoRowHeights.reduce((sum, h) => sum + h, 0);
  const infoBoxBottom = infoRowTop - infoBoxH;

  ctx.page.drawRectangle({
    x: MARGIN,
    y: infoBoxBottom,
    width: CONTENT_WIDTH,
    height: infoBoxH,
    borderColor: BORDER,
    borderWidth: 1,
  });
  ctx.page.drawLine({
    start: { x: MARGIN + infoColW, y: infoRowTop },
    end: { x: MARGIN + infoColW, y: infoBoxBottom },
    thickness: 1,
    color: BORDER,
  });
  ctx.page.drawLine({
    start: { x: MARGIN + infoColW * 2, y: infoRowTop },
    end: { x: MARGIN + infoColW * 2, y: infoBoxBottom },
    thickness: 1,
    color: BORDER,
  });

  let rowY = infoRowTop;
  infoRows.forEach((row, rowIndex) => {
    const rowH = infoRowHeights[rowIndex];
    const rowBottom = rowY - rowH;
    if (rowIndex < infoRows.length - 1) {
      ctx.page.drawLine({
        start: { x: MARGIN, y: rowBottom },
        end: { x: MARGIN + CONTENT_WIDTH, y: rowBottom },
        thickness: 1,
        color: BORDER,
      });
    }
    const labelY = rowY - 12;
    const valueY = labelY - 12;
    row.forEach((cell, cellIndex) => {
      const x = MARGIN + infoColW * cellIndex + infoPad;
      drawText(ctx, cell.label.toUpperCase(), x, labelY, {
        size: infoLabelSize,
        bold: true,
        color: MUTED,
      });
      drawWrapped(ctx, cell.value, x, valueY, infoColW - infoPad * 2, {
        size: infoValueSize,
        bold: true,
        lineHeight: infoValueSize + 2,
      });
    });
    rowY = rowBottom;
  });

  y = infoBoxBottom - 20;

  const salaryRevisionRows = getPayslipSalaryRevisionRows(payslip);
  if (salaryRevisionRows.length > 0) {
    y = sectionTitle(ctx, "Salary revision this month", y);
    const revRowH = 18;
    const revHeaderH = 20;
    const revBoxH = revHeaderH + salaryRevisionRows.length * revRowH;
    const revBottom = y + 8 - revBoxH;
    ctx.page.drawRectangle({
      x: MARGIN,
      y: revBottom,
      width: CONTENT_WIDTH,
      height: revBoxH,
      borderColor: BORDER,
      borderWidth: 1,
    });
    ctx.page.drawRectangle({
      x: MARGIN,
      y: y + 8 - revHeaderH,
      width: CONTENT_WIDTH,
      height: revHeaderH,
      color: BRAND_BAND,
    });
    const revCols = [0, 0.34, 0.58, 0.76].map((part) => MARGIN + CONTENT_WIDTH * part);
    drawText(ctx, "PERIOD", revCols[0]! + 8, y + 2, { size: 7, bold: true, color: WHITE });
    drawRight(ctx, "MONTHLY SALARY", revCols[2]! - 8, y + 2, { size: 7, bold: true, color: WHITE });
    drawRight(ctx, "PAID DAYS", revCols[3]! - 8, y + 2, { size: 7, bold: true, color: WHITE });
    drawRight(ctx, "AMOUNT (Rs.)", MARGIN + CONTENT_WIDTH - 8, y + 2, {
      size: 7,
      bold: true,
      color: WHITE,
    });
    salaryRevisionRows.forEach((row, index) => {
      const rowTop = y + 8 - revHeaderH - index * revRowH;
      drawText(ctx, row.period, revCols[0]! + 8, rowTop - 13, { size: 8, color: TEXT });
      drawRight(ctx, formatAmountIndian(row.monthlySalary), revCols[2]! - 8, rowTop - 13, {
        size: 8,
        color: TEXT,
      });
      drawRight(ctx, String(row.paidDays), revCols[3]! - 8, rowTop - 13, {
        size: 8,
        color: TEXT,
      });
      drawRight(ctx, formatAmountIndian(row.amount), MARGIN + CONTENT_WIDTH - 8, rowTop - 13, {
        size: 8,
        color: TEXT,
      });
    });
    y = revBottom - 20;
  }

  // ── Earnings and deductions ─────────────────────────────────────────
  y = sectionTitle(ctx, "Earnings and deductions", y);

  const c1 = MARGIN;
  const c1W = CONTENT_WIDTH * 0.32;
  const c2 = c1 + c1W;
  const c2W = CONTENT_WIDTH * 0.18;
  const c3 = c2 + c2W;
  const c3W = CONTENT_WIDTH * 0.32;
  const c4 = c3 + c3W;
  const rowH = 18;
  const headerRowH = 20;
  const maxRows = Math.max(earnings.length, deductions.length, 1);
  const tableH = headerRowH + maxRows * rowH + rowH;
  const tableTop = y + 6;
  const tableBottom = tableTop - tableH;

  ctx.page.drawRectangle({
    x: MARGIN,
    y: tableBottom,
    width: CONTENT_WIDTH,
    height: tableH,
    borderColor: BORDER,
    borderWidth: 1,
  });
  ctx.page.drawRectangle({
    x: MARGIN + 0.5,
    y: tableTop - headerRowH,
    width: CONTENT_WIDTH - 1,
    height: headerRowH,
    color: BRAND_BAND,
  });

  const drawV = (x: number, top: number, bottom: number) => {
    ctx.page.drawLine({
      start: { x, y: top },
      end: { x, y: bottom },
      thickness: 1,
      color: BORDER,
    });
  };
  drawV(c2, tableTop, tableBottom);
  drawV(c3, tableTop, tableBottom);
  drawV(c4, tableTop, tableBottom);

  const headTextY = tableTop - 13;
  drawText(ctx, "EARNINGS", c1 + 8, headTextY, { size: 7.5, bold: true, color: WHITE });
  drawRight(ctx, "AMOUNT (Rs.)", c3 - 8, headTextY, { size: 7.5, bold: true, color: WHITE });
  drawText(ctx, "DEDUCTIONS", c3 + 8, headTextY, { size: 7.5, bold: true, color: WHITE });
  drawRight(ctx, "AMOUNT (Rs.)", MARGIN + CONTENT_WIDTH - 8, headTextY, {
    size: 7.5,
    bold: true,
    color: WHITE,
  });

  let lineY = tableTop - headerRowH;
  ctx.page.drawLine({
    start: { x: MARGIN, y: lineY },
    end: { x: MARGIN + CONTENT_WIDTH, y: lineY },
    thickness: 1,
    color: BORDER,
  });

  for (let i = 0; i < maxRows; i++) {
    const bottom = lineY - rowH;
    ctx.page.drawLine({
      start: { x: MARGIN, y: bottom },
      end: { x: MARGIN + CONTENT_WIDTH, y: bottom },
      thickness: 0.6,
      color: ROW_LINE,
    });
    const earning = earnings[i];
    const deduction = deductions[i];
    const textY = bottom + 5;
    if (earning) {
      const label = wrapText(ctx, earning.label, c1W - 14, 8)[0] ?? earning.label;
      drawText(ctx, label, c1 + 8, textY, { size: 8 });
      drawRight(ctx, formatAmountIndian(earning.amount), c3 - 8, textY, { size: 8 });
    }
    if (deduction) {
      const label = wrapText(ctx, deduction.label, c3W - 14, 8)[0] ?? deduction.label;
      drawText(ctx, label, c3 + 8, textY, { size: 8 });
      drawRight(ctx, formatAmountIndian(deduction.amount), MARGIN + CONTENT_WIDTH - 8, textY, {
        size: 8,
      });
    }
    lineY = bottom;
  }

  ctx.page.drawRectangle({
    x: MARGIN + 0.5,
    y: tableBottom,
    width: CONTENT_WIDTH - 1,
    height: rowH,
    color: HIGHLIGHT,
  });
  drawV(c2, lineY, tableBottom);
  drawV(c3, lineY, tableBottom);
  drawV(c4, lineY, tableBottom);
  const totalTextY = tableBottom + 5;
  drawText(ctx, "Gross earnings", c1 + 8, totalTextY, { size: 8.5, bold: true });
  drawRight(ctx, formatAmountIndian(grossEarnings), c3 - 8, totalTextY, { size: 8.5, bold: true });
  drawText(ctx, "Total deductions", c3 + 8, totalTextY, { size: 8.5, bold: true });
  drawRight(ctx, formatAmountIndian(totalDeductions), MARGIN + CONTENT_WIDTH - 8, totalTextY, {
    size: 8.5,
    bold: true,
  });

  y = tableBottom - 16;

  if (payslip.payrollMonth >= "2026-12" && payslip.employerContributions.length > 0) {
    y = sectionTitle(ctx, "Employer contributions (company paid; not deducted from net pay)", y);
    const lines = payslip.employerContributions;
    const rowHeight = 15;
    const boxHeight = (lines.length + 1) * rowHeight + 8;
    const boxTop = y + 4;
    const boxBottom = boxTop - boxHeight;
    ctx.page.drawRectangle({
      x: MARGIN,
      y: boxBottom,
      width: CONTENT_WIDTH,
      height: boxHeight,
      borderColor: BORDER,
      borderWidth: 1,
    });
    lines.forEach((line, index) => {
      const rowY = boxTop - 13 - index * rowHeight;
      drawText(ctx, line.label, MARGIN + 8, rowY, { size: 8 });
      drawRight(ctx, formatAmountIndian(line.amount), MARGIN + CONTENT_WIDTH - 8, rowY, { size: 8 });
    });
    const totalY = boxBottom + 5;
    drawText(ctx, "Total employer contributions", MARGIN + 8, totalY, { size: 8.5, bold: true });
    drawRight(ctx, formatAmountIndian(payslip.employerContributionTotal), MARGIN + CONTENT_WIDTH - 8, totalY, { size: 8.5, bold: true });
    y = boxBottom - 16;
  }

  // ── Net pay formula ─────────────────────────────────────────────────
  const netFormula = `Rs. ${formatAmountIndian(grossEarnings)} (Gross Earnings) - Rs. ${formatAmountIndian(totalDeductions)} (Deductions) = Rs. ${formatAmountIndian(netPay)} (Net Pay)`;
  const netSize = 9;
  const netLineH = 12;
  const netPadY = 14;
  const netLines = wrapText(ctx, netFormula, CONTENT_WIDTH - 28, netSize, true);
  const netH = Math.max(42, netPadY * 2 + netLines.length * netLineH);
  const netBandBottom = y - netH;
  ctx.page.drawRectangle({
    x: MARGIN,
    y: netBandBottom,
    width: CONTENT_WIDTH,
    height: netH,
    color: BRAND,
  });
  // Vertically center the text block in the bar (pdf-lib baseline ≈ mid-glyph + 0.32em)
  const netFirstBaseline =
    netBandBottom +
    netH / 2 +
    ((netLines.length - 1) * netLineH) / 2 -
    netSize * 0.32;
  netLines.forEach((line, index) => {
    const lineWidth = measure(ctx, line, netSize, true);
    drawText(
      ctx,
      line,
      MARGIN + (CONTENT_WIDTH - lineWidth) / 2,
      netFirstBaseline - index * netLineH,
      {
        size: netSize,
        bold: true,
        color: WHITE,
      },
    );
  });
  y = y - netH - 14;

  const wordsPrefix = "Amount in words ";
  drawText(ctx, wordsPrefix, MARGIN, y, { size: 9, bold: true });
  const prefixW = measure(ctx, wordsPrefix, 9, true);
  const wordsHeight = drawWrapped(
    ctx,
    amountToIndianWords(netPay),
    MARGIN + prefixW,
    y,
    CONTENT_WIDTH - prefixW,
    { size: 9, lineHeight: 12 },
  );
  y -= Math.max(14, wordsHeight) + 12;

  // ── Payment details ─────────────────────────────────────────────────
  const payColumns = 3;
  const payRows = Math.max(1, Math.ceil(paymentDetails.length / payColumns));
  const payH = 16 + payRows * 32;
  ctx.page.drawRectangle({
    x: MARGIN,
    y: y - payH,
    width: CONTENT_WIDTH,
    height: payH,
    color: PANEL,
    borderColor: BORDER,
    borderWidth: 1,
  });
  const payColW = CONTENT_WIDTH / payColumns;
  paymentDetails.forEach((detail, index) => {
    const column = index % payColumns;
    const row = Math.floor(index / payColumns);
    const x = MARGIN + payColW * column + 10;
    const rowTop = y - row * 32;
    drawText(ctx, detail.label.toUpperCase(), x, rowTop - 14, {
      size: 7,
      bold: true,
      color: MUTED,
    });
    drawWrapped(ctx, detail.value, x, rowTop - 28, payColW - 18, {
      size: 8.5,
      bold: true,
      lineHeight: 11,
    });
  });
  y = y - payH - 16;

  // ── Notes ───────────────────────────────────────────────────────────
  y = sectionTitle(ctx, "Notes", y);
  notes.forEach((note, index) => {
    const used = drawWrapped(ctx, `${index + 1}. ${note}`, MARGIN, y, CONTENT_WIDTH, {
      size: 8,
      color: MUTED,
      lineHeight: 11,
    });
    y -= used + 4;
  });

  // ── Footer ──────────────────────────────────────────────────────────
  const footerH = 92;
  ctx.page.drawRectangle({
    x: 0,
    y: 0,
    width: PAGE_WIDTH,
    height: footerH,
    color: BRAND_DEEP,
  });
  ctx.page.drawRectangle({
    x: PAGE_WIDTH * 0.35,
    y: 0,
    width: PAGE_WIDTH * 0.65,
    height: footerH,
    color: BRAND,
    opacity: 0.45,
  });
  await drawBandDecor(ctx, 0, footerH, { mirror: true, edge: "footer-top" });

  drawText(ctx, footer.companyName, MARGIN, footerH - 28, {
    size: 9,
    bold: true,
    color: WHITE,
  });
  drawRight(ctx, PAYSLIP_DESIGN.confidentialLabel, PAGE_WIDTH - MARGIN, footerH - 28, {
    size: 7.5,
    bold: true,
    color: rgb(0.9, 0.88, 1),
  });

  let footerY = footerH - 42;
  footer.addressLines.forEach((line) => {
    drawText(ctx, line, MARGIN, footerY, {
      size: 7.5,
      color: rgb(0.9, 0.88, 1),
    });
    footerY -= 11;
  });
  if (footer.contactLine) {
    drawText(ctx, footer.contactLine, MARGIN, footerY, {
      size: 7.5,
      color: rgb(0.86, 0.84, 0.98),
    });
  }

  return pdf.save();
}
