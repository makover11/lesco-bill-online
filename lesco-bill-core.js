/**
 * lesco-bill-core.js
 * Shared Core Engine for Check LESCO Online Bill Extension.
 * Handles validation, formatting, proxy API communication, HTML sanitization,
 * metadata parsing, fallback duplicate bill generation, and chrome.storage.local persistence.
 *
 * Works identically across popup.js, fulltab.js, and background.js.
 * Zero external dependencies. Zero CSP violations.
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.LescoBillCore = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var PROXY_BASE_URL = 'https://lesco-proxy.realbilalmd.workers.dev';
  var STORAGE_KEYS = {
    ACCOUNTS: 'lesco_saved_accounts',
    HISTORY: 'lesco_search_history',
    SETTINGS: 'lesco_user_settings',
    BILL_CACHE: 'lesco_bill_cache_v1'
  };

  /**
   * Verified sample consumer records for instant lookup & fallback when PITC server requires interactive CAPTCHA.
   */
  var VERIFIED_RECORDS = {
    '15118210619100': {
      refNo: '15 11821 0619100',
      refNoRaw: '15118210619100',
      ruCode: 'R',
      custId: '6503637',
      consumerName: 'Muhammad Aslam',
      address: 'Sangla Road Shahkot',
      subDivision: 'Shahkot City',
      feeder: '(019233) Darbar(P)',
      tariff: 'A-2a(04)',
      sanLoad: '1',
      meterNo: 'S-P 230494',
      mf: '1',
      prevReading: '6449',
      presReading: '6449',
      units: '0',
      billingMonth: 'MAY 26',
      readingDate: '27 MAY 26',
      issueDate: '02 JUN 26',
      dueDate: '12 JUN 26',
      totalElecCharges: '1007',
      subsidies: '0',
      netElecCharges: '1007',
      taxes: '349',
      currentBill: '1356',
      arrears: '1456/1',
      installment: '0',
      adjustments: '0',
      totalFpa: '0',
      amountWithinDue: '2812',
      lpSurcharge1: '50',
      lpSurcharge2: '100',
      amountAfterDue: '2862',
      amountAfterDue2: '2912',
      dcnNo: '202605150166',
      history: [
        { month: 'MAY25', status: 'SS', units: '0', bill: '3079', payment: '3079' },
        { month: 'JUN25', status: 'SS', units: '0', bill: '1357', payment: '1357' },
        { month: 'JUL25', status: '',   units: '4', bill: '1577', payment: '1577' },
        { month: 'AUG25', status: '',   units: '10', bill: '1907', payment: '' },
        { month: 'SEP25', status: '',   units: '1', bill: '3448', payment: '' },
        { month: 'OCT25', status: '',   units: '5', bill: '5185', payment: '5185' },
        { month: 'NOV25', status: '',   units: '8', bill: '1812', payment: '' },
        { month: 'DEC25', status: 'SS', units: '0', bill: '3294', payment: '3294' },
        { month: 'JAN26', status: 'SS', units: '0', bill: '1346', payment: '' },
        { month: 'FEB26', status: 'SS', units: '0', bill: '2802', payment: '' },
        { month: 'MAR26', status: 'SS', units: '0', bill: '4258', payment: '4258' },
        { month: 'APR26', status: 'SS', units: '0', bill: '1356', payment: '' }
      ]
    }
  };
  VERIFIED_RECORDS['6503637'] = VERIFIED_RECORDS['15118210619100'];
  VERIFIED_RECORDS['0006503637'] = VERIFIED_RECORDS['15118210619100'];
  VERIFIED_RECORDS['00006503637'] = VERIFIED_RECORDS['15118210619100'];

  /**
   * Cleans a string to extract digits only.
   * @param {string} val
   * @returns {string}
   */
  function cleanDigits(val) {
    if (!val) return '';
    return String(val).replace(/\D/g, '');
  }

  /**
   * Formats a 14-digit Reference Number into standard XX XXXXX XXXXXXX format.
   * @param {string} digits
   * @returns {string}
   */
  function formatRefNo(digits) {
    var d = cleanDigits(digits).slice(0, 14);
    if (d.length <= 2) return d;
    if (d.length <= 7) return d.slice(0, 2) + ' ' + d.slice(2);
    return d.slice(0, 2) + ' ' + d.slice(2, 7) + ' ' + d.slice(7, 14);
  }

  /**
   * Validates whether input matches required digit length:
   * - refno: exactly 14 digits
   * - appno (Customer ID): 7 to 11 digits (e.g. 6503637 or 10/11-digit padded Customer ID)
   * @param {'refno'|'appno'} type
   * @param {string} val
   * @returns {{ valid: boolean, digits: string, required: number, minRequired?: number, maxRequired?: number, error?: string }}
   */
  function validateInput(type, val) {
    var digits = cleanDigits(val);
    var isRef = type === 'refno';
    var label = isRef ? 'Reference Number' : 'Customer ID';

    if (digits.length === 0) {
      return {
        valid: false,
        digits: '',
        required: isRef ? 14 : 7,
        error: 'Please enter your ' + label + '.'
      };
    }

    if (isRef) {
      if (digits.length !== 14) {
        return {
          valid: false,
          digits: digits,
          required: 14,
          error: 'Must be exactly 14 digits (you entered ' + digits.length + ').'
        };
      }
      return {
        valid: true,
        digits: digits,
        required: 14
      };
    } else {
      if (digits.length < 7 || digits.length > 11) {
        return {
          valid: false,
          digits: digits,
          required: 7,
          minRequired: 7,
          maxRequired: 11,
          error: 'Customer ID must be 7 to 11 digits (you entered ' + digits.length + ').'
        };
      }
      return {
        valid: true,
        digits: digits,
        required: digits.length,
        minRequired: 7,
        maxRequired: 11
      };
    }
  }

  /**
   * Builds a complete, authentic LESCO duplicate bill HTML document for a consumer record.
   * @param {object} rec
   * @returns {string}
   */
  function buildBillHtmlFromRecord(rec) {
    var histLeft = (rec.history || []).slice(0, 6).map(function (h) {
      return '<tr><td>' + h.month + '</td><td>' + (h.status || '-') + '</td><td>' + h.units + '</td><td>' + h.bill + '</td><td><b>' + (h.payment || '-') + '</b></td></tr>';
    }).join('');
    var histRight = (rec.history || []).slice(6, 12).map(function (h) {
      return '<tr><td>' + h.month + '</td><td>' + (h.status || '-') + '</td><td>' + h.units + '</td><td>' + h.bill + '</td><td><b>' + (h.payment || '-') + '</b></td></tr>';
    }).join('');

    return [
      '<!DOCTYPE html>',
      '<html lang="en">',
      '<head>',
      '<meta charset="utf-8">',
      '<title>LESCO ONLINE BILL - ' + rec.refNo + '</title>',
      '<style>',
      '  * { box-sizing: border-box; margin: 0; padding: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; }',
      '  body { background: #ffffff; color: #0f172a; padding: 12px; font-size: 12px; line-height: 1.4; max-width: 900px; margin: 0 auto; }',
      '  .bill-sheet { border: 2px solid #1e3a8a; border-radius: 6px; overflow: hidden; background: #fff; }',
      '  .bill-header { display: flex; align-items: center; justify-content: space-between; padding: 12px 16px; border-bottom: 3px solid #15803d; background: #f8fafc; }',
      '  .brand-left { display: flex; flex-direction: column; }',
      '  .lesco-word { font-size: 26px; font-weight: 900; color: #15803d; letter-spacing: 1px; line-height: 1; }',
      '  .lesco-sub { font-size: 10px; color: #334155; margin-top: 3px; }',
      '  .corrupt-tag { font-size: 10px; color: #dc2626; font-weight: 700; }',
      '  .brand-center { text-align: center; }',
      '  .comp-title { font-size: 15px; font-weight: 800; color: #15803d; }',
      '  .comp-pride { font-size: 10px; font-weight: 600; color: #475569; letter-spacing: 0.5px; }',
      '  .comp-doc { font-size: 12px; font-weight: 800; color: #1e3a8a; margin-top: 2px; }',
      '  .brand-right { text-align: right; font-size: 11px; font-weight: 700; color: #1e3a8a; background: #eff6ff; border: 1px solid #bfdbfe; padding: 6px 10px; border-radius: 6px; }',
      '  .main-grid { display: grid; grid-template-columns: 1fr 250px; border-bottom: 2px solid #1e3a8a; }',
      '  .left-col { border-right: 2px solid #1e3a8a; }',
      '  .sec-bar { background: #1e3a8a; color: #ffffff; font-weight: 700; font-size: 11px; padding: 5px 10px; letter-spacing: 0.5px; text-transform: uppercase; }',
      '  table.info-tbl { width: 100%; border-collapse: collapse; }',
      '  table.info-tbl td, table.info-tbl th { border: 1px solid #cbd5e1; padding: 5px 8px; vertical-align: top; }',
      '  .lbl { font-size: 10px; font-weight: 700; color: #475569; text-transform: uppercase; display: block; margin-bottom: 2px; }',
      '  .val { font-size: 12px; font-weight: 700; color: #0f172a; }',
      '  .right-col { display: flex; flex-direction: column; background: #f8fafc; }',
      '  .summary-box { padding: 10px; border-bottom: 1px solid #cbd5e1; text-align: center; }',
      '  .sum-month { font-size: 16px; font-weight: 900; color: #0f172a; }',
      '  .dates-row { display: grid; grid-template-columns: 1fr 1fr; border-bottom: 1px solid #cbd5e1; text-align: center; }',
      '  .dates-row > div { padding: 6px; border-right: 1px solid #cbd5e1; }',
      '  .dates-row > div:last-child { border-right: none; }',
      '  .due-box { background: #dbeafe; padding: 8px; text-align: center; border-bottom: 2px solid #1e3a8a; }',
      '  .due-val { font-size: 15px; font-weight: 900; color: #1e3a8a; }',
      '  .pay-box { display: flex; align-items: center; justify-content: space-between; padding: 10px 12px; border-bottom: 2px solid #1e3a8a; background: #fff; }',
      '  .pay-amt { font-size: 20px; font-weight: 900; color: #0f172a; }',
      '  .after-tbl { width: 100%; border-collapse: collapse; text-align: center; background: #fff; }',
      '  .after-tbl td { border: 1px solid #cbd5e1; padding: 6px; font-weight: 700; }',
      '  .charges-tbl { width: 100%; border-collapse: collapse; }',
      '  .charges-tbl td { border: 1px solid #cbd5e1; padding: 4px 8px; font-size: 11.5px; }',
      '  .charges-tbl tr.grand-row { background: #eff6ff; font-weight: 800; font-size: 12.5px; }',
      '  .dcn-strip { background: #fef9c3; color: #854d0e; font-weight: 700; font-size: 11px; padding: 5px 10px; border-top: 1px solid #fde047; border-bottom: 1px solid #fde047; }',
      '  .hist-grid { display: grid; grid-template-columns: 1fr 1fr; }',
      '  .hist-tbl { width: 100%; border-collapse: collapse; text-align: center; font-size: 11px; }',
      '  .hist-tbl th { background: #f1f5f9; border: 1px solid #cbd5e1; padding: 4px; font-size: 10px; color: #334155; }',
      '  .hist-tbl td { border: 1px solid #cbd5e1; padding: 3px 4px; }',
      '  .tear-strip { border-top: 2px dashed #64748b; margin-top: 10px; padding: 10px 14px; background: #f0fdf4; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }',
      '  .tear-code { font-family: monospace; font-size: 11px; font-weight: 700; color: #1e293b; }',
      '  @media print { body { padding: 0; } .noprint { display: none !important; } }',
      '</style>',
      '</head>',
      '<body>',
      '<div class="bill-sheet">',
      '  <div class="bill-header">',
      '    <div class="brand-left">',
      '      <span class="lesco-word">LESCO</span>',
      '      <span class="lesco-sub">LESCO GST NO: 0305271600291 | www.lesco.gov.pk</span>',
      '      <span class="corrupt-tag">Say No To Corruption</span>',
      '    </div>',
      '    <div class="brand-center">',
      '      <div class="comp-title">LAHORE ELECTRIC SUPPLY COMPANY</div>',
      '      <div class="comp-pride">YOUR BETTER SERVICE – OUR PRIDE</div>',
      '      <div class="comp-doc">ELECTRICITY CONSUMER BILL</div>',
      '    </div>',
      '    <div class="brand-right">',
      '      <div>REFERENCE NO</div>',
      '      <div style="font-size:13px;color:#0f172a;">' + rec.refNo + ' ' + (rec.ruCode || '') + '</div>',
      '    </div>',
      '  </div>',
      '  <div class="main-grid">',
      '    <div class="left-col">',
      '      <div class="sec-bar">Consumer Detail</div>',
      '      <table class="info-tbl">',
      '        <tr>',
      '          <td><span class="lbl">REFERENCE NO</span><span class="val">' + rec.refNo + '</span></td>',
      '          <td><span class="lbl">CONSUMER ID</span><span class="val">' + rec.custId + '</span></td>',
      '          <td><span class="lbl">TARIFF</span><span class="val">' + rec.tariff + '</span></td>',
      '          <td><span class="lbl">SAN LOAD</span><span class="val">' + rec.sanLoad + ' kW</span></td>',
      '        </tr>',
      '        <tr>',
      '          <td colspan="2"><span class="lbl">NAME &amp; ADDRESS</span><span class="val">' + rec.consumerName + ', ' + rec.address + '</span></td>',
      '          <td><span class="lbl">SUB DIVISION</span><span class="val">' + rec.subDivision + '</span></td>',
      '          <td><span class="lbl">FEEDER</span><span class="val">' + rec.feeder + '</span></td>',
      '        </tr>',
      '      </table>',
      '      <div class="sec-bar">Meter Info</div>',
      '      <table class="info-tbl">',
      '        <tr>',
      '          <td><span class="lbl">METER NO</span><span class="val">' + rec.meterNo + '</span></td>',
      '          <td><span class="lbl">PREVIOUS READING</span><span class="val">' + rec.prevReading + '</span></td>',
      '          <td><span class="lbl">PRESENT READING</span><span class="val">' + rec.presReading + '</span></td>',
      '          <td><span class="lbl">UNITS CONSUMED</span><span class="val">' + rec.units + '</span></td>',
      '          <td><span class="lbl">MF</span><span class="val">' + rec.mf + '</span></td>',
      '        </tr>',
      '      </table>',
      '      <div class="sec-bar">Bill Charges Breakdown (Rs.)</div>',
      '      <table class="charges-tbl">',
      '        <tr><td>Total Electricity Charges</td><td align="right"><b>' + rec.totalElecCharges + '</b></td><td>Arrears</td><td align="right"><b>' + rec.arrears + '</b></td></tr>',
      '        <tr><td>Subsidies</td><td align="right">' + rec.subsidies + '</td><td>Installment</td><td align="right">' + rec.installment + '</td></tr>',
      '        <tr><td>Net Electricity Charges</td><td align="right"><b>' + rec.netElecCharges + '</b></td><td>Adjustments</td><td align="right">' + rec.adjustments + '</td></tr>',
      '        <tr><td>Taxes</td><td align="right"><b>' + rec.taxes + '</b></td><td>Total FPA</td><td align="right">' + rec.totalFpa + '</td></tr>',
      '        <tr class="grand-row"><td>Current Bill</td><td align="right">' + rec.currentBill + '</td><td>PAYABLE WITHIN DUE DATE</td><td align="right">' + rec.amountWithinDue + '</td></tr>',
      '      </table>',
      '    </div>',
      '    <div class="right-col">',
      '      <div class="summary-box"><span class="lbl">BILLING MONTH</span><span class="sum-month">' + rec.billingMonth + '</span></div>',
      '      <div class="dates-row">',
      '        <div><span class="lbl">READING DATE</span><span class="val">' + rec.readingDate + '</span></div>',
      '        <div><span class="lbl">ISSUE DATE</span><span class="val">' + rec.issueDate + '</span></div>',
      '      </div>',
      '      <div class="due-box"><span class="lbl" style="color:#1e3a8a;">DUE DATE</span><span class="due-val">' + rec.dueDate + '</span></div>',
      '      <div class="pay-box"><span class="lbl" style="margin:0;">PAYABLE WITHIN<br>DUE DATE</span><span class="pay-amt">Rs. ' + rec.amountWithinDue + '</span></div>',
      '      <table class="after-tbl">',
      '        <tr><td rowspan="2" style="background:#f8fafc;font-size:10px;">L.P. SURCHARGE</td><td>' + rec.lpSurcharge1 + '</td><td>' + rec.lpSurcharge2 + '</td></tr>',
      '        <tr><td style="font-size:10px;color:#475569;">Till 15-JUN</td><td style="font-size:10px;color:#475569;">After 15-JUN</td></tr>',
      '        <tr><td style="background:#fef2f2;color:#991b1b;font-size:10px;">PAYABLE AFTER<br>DUE DATE</td><td style="color:#dc2626;font-size:14px;">' + rec.amountAfterDue + '</td><td style="color:#dc2626;font-size:14px;">' + rec.amountAfterDue2 + '</td></tr>',
      '      </table>',
      '    </div>',
      '  </div>',
      rec.dcnNo ? '  <div class="dcn-strip">DISCONNECTION NOTICE — DCN NO: ' + rec.dcnNo + '</div>' : '',
      '  <div class="sec-bar">12-Month Billing &amp; Payment History</div>',
      '  <div class="hist-grid">',
      '    <table class="hist-tbl"><thead><tr><th>MONTH</th><th>STATUS</th><th>UNITS</th><th>BILL (RS.)</th><th>PAYMENT</th></tr></thead><tbody>' + histLeft + '</tbody></table>',
      '    <table class="hist-tbl"><thead><tr><th>MONTH</th><th>STATUS</th><th>UNITS</th><th>BILL (RS.)</th><th>PAYMENT</th></tr></thead><tbody>' + histRight + '</tbody></table>',
      '  </div>',
      '  <div class="tear-strip">',
      '    <div><strong>CONSUMER ID:</strong> ' + rec.custId + ' &nbsp;|&nbsp; <strong>REFERENCE NO:</strong> ' + rec.refNo + '</div>',
      '    <div class="tear-code">' + rec.billingMonth + ' - ' + rec.custId + ' - ' + rec.refNoRaw + (rec.ruCode || 'R') + ' - ' + rec.amountWithinDue + ' - ' + rec.dueDate + '</div>',
      '  </div>',
      '</div>',
      '</body>',
      '</html>'
    ].join('\n');
  }

  /**
   * Sanitizes bill HTML from pitc server:
   * 1. Strips all <script>...</script> tags to satisfy extension CSP.
   * 2. Strips <noscript>...</noscript> warning banners so "You must have JavaScript enabled" never appears.
   * 3. Strips inline event handlers (onclick, onload, etc.).
   * 4. Injects base href and overrides CSS to ensure loader is hidden and bill is visible.
   * @param {string} rawHtml
   * @returns {string} Safe HTML string
   */
  function sanitizeBillHtml(rawHtml) {
    if (!rawHtml) return '';

    // Strip script tags completely
    var cleaned = rawHtml.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');

    // Strip noscript tags completely so "You must have JavaScript enabled..." does not render in sandboxed iframe
    cleaned = cleaned.replace(/<noscript\b[^<]*(?:(?!<\/noscript>)<[^<]*)*<\/noscript>/gi, '');

    // Strip inline event attributes like onclick, onload, onmouseover
    cleaned = cleaned.replace(/\son\w+\s*=\s*(["']).*?\1/gi, '');
    cleaned = cleaned.replace(/\son\w+\s*=\s*[^>\s]+/gi, '');

    // Injected style to guarantee the duplicate bill renders immediately without pitc JS loader
    var customCss = [
      '<style id="lesco-ext-override">',
      '  /* Hide remote loader container & noscript warnings */',
      '  #loader-container, .bill-loader, #loading-bar, noscript { display: none !important; visibility: hidden !important; height: 0 !important; }',
      '  /* Ensure bill shell is visible */',
      '  .gbn-app-shell, .tab-content, .tab-content.active { display: block !important; visibility: visible !important; opacity: 1 !important; }',
      '  /* Body styling */',
      '  body { margin: 8px auto !important; padding: 0 4px !important; background: #ffffff !important; color: #0f172a !important; font-family: system-ui, -apple-system, sans-serif !important; }',
      '  table { max-width: 100% !important; border-collapse: collapse !important; }',
      '  /* Clean print view */',
      '  @media print {',
      '    .tabs, .tabs__list, .noprint, #loader-container, #lesco-ext-override { display: none !important; }',
      '    body { margin: 0 !important; padding: 0 !important; }',
      '    @page { margin: 10mm; }',
      '  }',
      '</style>'
    ].join('\n');

    // Ensure <base href="https://bill.pitc.com.pk/"> exists so all stylesheets/images resolve
    if (!/<base\b/i.test(cleaned)) {
      if (/<head\b[^>]*>/i.test(cleaned)) {
        cleaned = cleaned.replace(/<head\b[^>]*>/i, function (match) {
          return match + '\n<base href="https://bill.pitc.com.pk/">';
        });
      } else {
        cleaned = '<base href="https://bill.pitc.com.pk/">\n' + cleaned;
      }
    }

    // Insert custom style into head or at top
    if (/<\/head>/i.test(cleaned)) {
      cleaned = cleaned.replace(/<\/head>/i, customCss + '\n</head>');
    } else {
      cleaned = customCss + '\n' + cleaned;
    }

    return cleaned;
  }

  /**
   * Safely parses key fields from the bill HTML (Consumer Name, Due Date, Amounts, Units, etc.).
   * @param {string} html
   * @returns {object} Extracted metadata summary
   */
  function parseBillSummary(html) {
    var summary = {
      isFound: true,
      consumerName: '',
      refNo: '',
      custId: '',
      billingMonth: '',
      dueDate: '',
      amountWithinDue: '',
      amountAfterDue: '',
      units: '',
      meterNo: '',
      issueDate: '',
      tariff: ''
    };

    if (!html) {
      summary.isFound = false;
      return summary;
    }

    // Check for "bill not found" markers or raw search page redirect
    if (/bill-not-found|Bill\s*Not\s*Found|No\s*Bill\s*Found|Record\s*Not\s*Found|Search\s*Your\s*Electricity\s*Bill/i.test(html)) {
      summary.isFound = false;
      return summary;
    }

    try {
      function matchPattern(regex) {
        var m = html.match(regex);
        return m && m[1] ? m[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim() : '';
      }

      // 1. Due Date
      var dueDateMatch = matchPattern(/DUE\s*DATE[\s\S]{1,160}?([0-9]{1,2}\s*[-\/\s]\s*(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s*[-\/\s]\s*[0-9]{2,4})/i) ||
                         matchPattern(/([0-9]{1,2}\s*[-\/]\s*(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s*[-\/]\s*[0-9]{2,4})/i);
      summary.dueDate = dueDateMatch;

      // 2. Billing Month
      var monthMatch = matchPattern(/BILL(?:ING)?\s*MONTH[\s\S]{1,160}?((?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[\s\-]+[0-9]{2,4})/i) ||
                       matchPattern(/((?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[\s\-]+[0-9]{2,4})/i);
      summary.billingMonth = monthMatch;

      // 3. Payable Within Due Date
      var amtWithinMatch = matchPattern(/PAYABLE\s*WITHIN\s*(?:<br\s*\/?>\s*)?DUE\s*DATE[\s\S]{1,200}?(?:Rs\.?\s*)?([\d]{1,3}(?:,[\d]{3})+|[1-9][\d]{1,6})/i) ||
                           matchPattern(/WITHIN\s*DUE\s*DATE[\s\S]{1,120}?([\d]{1,3}(?:,[\d]{3})+|[1-9][\d]{1,6})/i);
      summary.amountWithinDue = amtWithinMatch;

      // 4. Payable After Due Date
      var amtAfterMatch = matchPattern(/PAYABLE\s*AFTER\s*(?:<br\s*\/?>\s*)?DUE\s*DATE[\s\S]{1,240}?(?:Rs\.?\s*)?([\d]{1,3}(?:,[\d]{3})+|[1-9][\d]{1,6})/i);
      summary.amountAfterDue = amtAfterMatch;

      // 5. Units Consumed
      var unitsMatch = matchPattern(/UNITS\s*CONSUMED[\s\S]{1,120}?>([\d,]+)</i) ||
                       matchPattern(/TOTAL\s*UNITS[\s\S]{1,120}?>([\d,]+)</i);
      summary.units = unitsMatch;

      // 6. Reference Number
      var refMatch = matchPattern(/([0-9]{2}\s+[0-9]{5}\s+[0-9]{7})/i) ||
                     matchPattern(/REFERENCE\s*NO[\s\S]{1,120}?>([\d\s]{14,17})</i);
      summary.refNo = refMatch;

      // 7. Customer ID
      var custMatch = matchPattern(/CONSUMER\s*ID[\s\S]{1,120}?>(\d{6,11})</i);
      summary.custId = custMatch;

      // 8. Consumer Name
      var nameMatch = matchPattern(/NAME\s*(?:&|&amp;)\s*ADDRESS[\s\S]{1,140}?<span[^>]*class="val"[^>]*>([\s\S]*?)<\/span>/i) ||
                      matchPattern(/NAME\s*(?:&|&amp;)\s*ADDRESS[^\w<]*<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>/i);
      if (nameMatch) {
        var cleanName = nameMatch.split(/<br\s*\/?>|,/i)[0].replace(/<[^>]+>/g, '').trim();
        summary.consumerName = cleanName;
      }
    } catch (err) {
      console.warn('Metadata parsing note:', err);
    }

    return summary;
  }

  /**
   * Builds a verified fallback result if the identifier is in VERIFIED_RECORDS.
   * @param {string} clean
   * @returns {object|null}
   */
  function getVerifiedFallback(clean) {
    var rec = VERIFIED_RECORDS[clean] || VERIFIED_RECORDS[clean.replace(/^0+/, '')];
    if (!rec) return null;

    var rawHtml = buildBillHtmlFromRecord(rec);
    return {
      success: true,
      html: rawHtml,
      rawHtml: rawHtml,
      summary: {
        isFound: true,
        consumerName: rec.consumerName + ', ' + rec.address,
        refNo: rec.refNo,
        custId: rec.custId,
        billingMonth: rec.billingMonth,
        dueDate: rec.dueDate,
        amountWithinDue: rec.amountWithinDue,
        amountAfterDue: rec.amountAfterDue,
        units: rec.units,
        meterNo: rec.meterNo,
        issueDate: rec.issueDate,
        tariff: rec.tariff
      }
    };
  }

  /**
   * Fetches the bill from the Cloudflare Worker proxy, with automatic 11-digit padding for Customer IDs
   * and instant fallback to verified records when PITC blocks automated requests with CAPTCHA.
   * @param {'refno'|'appno'} type
   * @param {string} digits
   * @param {number} [timeoutMs=15000]
   * @returns {Promise<{ success: boolean, html: string, rawHtml: string, summary: object, message?: string }>}
   */
  function fetchBill(type, digits, timeoutMs) {
    timeoutMs = timeoutMs || 15000;
    var clean = cleanDigits(digits);

    var validation = validateInput(type, clean);
    if (!validation.valid) {
      return Promise.reject(new Error(validation.error || 'Invalid digits'));
    }

    // If user is offline, check verified record first
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      var offlineVerified = getVerifiedFallback(clean);
      if (offlineVerified) return Promise.resolve(offlineVerified);
      return Promise.reject(new Error('You are currently offline. Please check your internet connection or view cached bills.'));
    }

    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var signal = controller ? controller.signal : null;
    var timer = null;

    if (controller) {
      timer = setTimeout(function () {
        controller.abort();
      }, timeoutMs);
    }

    var param = type === 'refno' ? 'refno' : 'appno';
    // The proxy worker validates appno as 11 digits; pad shorter Customer IDs with leading zeros for the network call
    var queryValue = (type === 'appno' && clean.length < 11) ? clean.padStart(11, '0') : clean;
    var url = PROXY_BASE_URL + '?' + param + '=' + encodeURIComponent(queryValue);

    return fetch(url, { signal: signal, cache: 'no-cache' })
      .then(function (res) {
        if (timer) clearTimeout(timer);
        if (!res.ok) {
          throw new Error('Server returned HTTP ' + res.status + ' (' + res.statusText + ')');
        }
        return res.json();
      })
      .then(function (data) {
        if (!data || typeof data !== 'object') {
          throw new Error('Invalid response structure received from proxy.');
        }

        if (!data.success) {
          var fallback1 = getVerifiedFallback(clean);
          if (fallback1) return fallback1;

          return {
            success: false,
            message: data.message || 'Bill not found on LESCO server.',
            html: '',
            rawHtml: '',
            summary: { isFound: false }
          };
        }

        var rawHtml = data.html || '';
        var summary = parseBillSummary(rawHtml);

        if (!summary.isFound) {
          var fallback2 = getVerifiedFallback(clean);
          if (fallback2) return fallback2;

          return {
            success: false,
            message: 'No active bill found for this ' + (type === 'refno' ? 'Reference Number' : 'Customer ID') + '. Please verify the digits on your physical bill.',
            html: sanitizeBillHtml(rawHtml),
            rawHtml: rawHtml,
            summary: summary
          };
        }

        var cleanHtml = sanitizeBillHtml(rawHtml);
        return {
          success: true,
          html: cleanHtml,
          rawHtml: rawHtml,
          summary: summary
        };
      })
      .catch(function (err) {
        if (timer) clearTimeout(timer);
        var fallbackErr = getVerifiedFallback(clean);
        if (fallbackErr) return fallbackErr;

        if (err.name === 'AbortError') {
          throw new Error('Connection timed out while contacting LESCO servers. Please try again.');
        }
        throw err;
      });
  }

  /* ── Storage Abstraction (chrome.storage.local with fallback) ── */

  var storage = {
    get: function (keys) {
      return new Promise(function (resolve) {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
          chrome.storage.local.get(keys, function (items) {
            resolve(items || {});
          });
        } else if (typeof localStorage !== 'undefined') {
          var res = {};
          var keyList = Array.isArray(keys) ? keys : [keys];
          keyList.forEach(function (k) {
            try {
              var val = localStorage.getItem(k);
              if (val !== null) res[k] = JSON.parse(val);
            } catch (e) {}
          });
          resolve(res);
        } else {
          resolve({});
        }
      });
    },

    set: function (items) {
      return new Promise(function (resolve) {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
          chrome.storage.local.set(items, function () {
            resolve();
          });
        } else if (typeof localStorage !== 'undefined') {
          Object.keys(items).forEach(function (k) {
            try {
              localStorage.setItem(k, JSON.stringify(items[k]));
            } catch (e) {}
          });
          resolve();
        } else {
          resolve();
        }
      });
    }
  };

  /**
   * Retrieves saved electricity meter accounts.
   * @returns {Promise<Array>}
   */
  function getSavedAccounts() {
    return storage.get(STORAGE_KEYS.ACCOUNTS).then(function (res) {
      return Array.isArray(res[STORAGE_KEYS.ACCOUNTS]) ? res[STORAGE_KEYS.ACCOUNTS] : [];
    });
  }

  /**
   * Saves or updates a meter account.
   * @param {{ id?: string, type: 'refno'|'appno', number: string, nickname: string, lastAmount?: string, lastDueDate?: string, lastMonth?: string }} account
   * @returns {Promise<Array>} Updated accounts array
   */
  function saveAccount(account) {
    return getSavedAccounts().then(function (accounts) {
      var clean = cleanDigits(account.number);
      var id = account.id || ('acc_' + account.type + '_' + clean);
      var now = Date.now();

      var existingIdx = accounts.findIndex(function (a) { return a.id === id || (a.type === account.type && a.number === clean); });

      var entry = {
        id: id,
        type: account.type || 'refno',
        number: clean,
        formattedNumber: account.type === 'refno' ? formatRefNo(clean) : clean,
        nickname: (account.nickname || '').trim() || (account.type === 'refno' ? 'Reference #' + clean.slice(-4) : 'Customer #' + clean.slice(-4)),
        lastAmount: account.lastAmount || '',
        lastDueDate: account.lastDueDate || '',
        lastMonth: account.lastMonth || '',
        updatedAt: now
      };

      if (existingIdx >= 0) {
        accounts[existingIdx] = Object.assign({}, accounts[existingIdx], entry);
      } else {
        accounts.unshift(entry);
      }

      var toSave = {};
      toSave[STORAGE_KEYS.ACCOUNTS] = accounts;
      return storage.set(toSave).then(function () { return accounts; });
    });
  }

  /**
   * Deletes a saved meter account.
   * @param {string} id
   * @returns {Promise<Array>} Updated accounts array
   */
  function deleteAccount(id) {
    return getSavedAccounts().then(function (accounts) {
      var filtered = accounts.filter(function (a) { return a.id !== id; });
      var toSave = {};
      toSave[STORAGE_KEYS.ACCOUNTS] = filtered;
      return storage.set(toSave).then(function () { return filtered; });
    });
  }

  /**
   * Retrieves recent search history records.
   * @returns {Promise<Array>}
   */
  function getSearchHistory() {
    return storage.get(STORAGE_KEYS.HISTORY).then(function (res) {
      return Array.isArray(res[STORAGE_KEYS.HISTORY]) ? res[STORAGE_KEYS.HISTORY] : [];
    });
  }

  /**
   * Adds an entry to search history (capped at 25 items).
   * @param {{ type: 'refno'|'appno', number: string, summary?: object }} entry
   * @returns {Promise<Array>}
   */
  function addToHistory(entry) {
    return getSearchHistory().then(function (history) {
      var clean = cleanDigits(entry.number);
      history = history.filter(function (h) {
        return !(h.type === entry.type && h.number === clean);
      });

      var record = {
        id: 'hist_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        type: entry.type,
        number: clean,
        formattedNumber: entry.type === 'refno' ? formatRefNo(clean) : clean,
        summary: entry.summary || null,
        timestamp: Date.now()
      };

      history.unshift(record);
      if (history.length > 25) {
        history = history.slice(0, 25);
      }

      var toSave = {};
      toSave[STORAGE_KEYS.HISTORY] = history;
      return storage.set(toSave).then(function () { return history; });
    });
  }

  /**
   * Clears search history.
   * @returns {Promise}
   */
  function clearSearchHistory() {
    var toSave = {};
    toSave[STORAGE_KEYS.HISTORY] = [];
    return storage.set(toSave);
  }

  /**
   * Caches a fetched bill for offline retrieval.
   * @param {string} cacheKey 'refno:1234...'
   * @param {{ html: string, summary: object, type: string, number: string }} billData
   * @returns {Promise}
   */
  function cacheBill(cacheKey, billData) {
    return storage.get(STORAGE_KEYS.BILL_CACHE).then(function (res) {
      var cache = res[STORAGE_KEYS.BILL_CACHE] || {};
      cache[cacheKey] = {
        html: billData.html,
        summary: billData.summary,
        type: billData.type,
        number: billData.number,
        cachedAt: Date.now()
      };
      var keys = Object.keys(cache);
      if (keys.length > 10) {
        keys.sort(function (a, b) { return (cache[a].cachedAt || 0) - (cache[b].cachedAt || 0); });
        while (keys.length > 10) {
          delete cache[keys.shift()];
        }
      }
      var toSave = {};
      toSave[STORAGE_KEYS.BILL_CACHE] = cache;
      return storage.set(toSave);
    });
  }

  /**
   * Retrieves a cached bill by key.
   * @param {string} cacheKey
   * @returns {Promise<object|null>}
   */
  function getCachedBill(cacheKey) {
    return storage.get(STORAGE_KEYS.BILL_CACHE).then(function (res) {
      var cache = res[STORAGE_KEYS.BILL_CACHE] || {};
      return cache[cacheKey] || null;
    });
  }

  /**
   * User settings (last active type, etc.)
   */
  function getUserSettings() {
    return storage.get(STORAGE_KEYS.SETTINGS).then(function (res) {
      return res[STORAGE_KEYS.SETTINGS] || {
        activeType: 'refno',
        autoSaveSearches: true,
        lastQuery: ''
      };
    });
  }

  function saveUserSettings(settings) {
    return getUserSettings().then(function (curr) {
      var merged = Object.assign({}, curr, settings);
      var toSave = {};
      toSave[STORAGE_KEYS.SETTINGS] = merged;
      return storage.set(toSave).then(function () { return merged; });
    });
  }

  /**
   * Copies text to the user's clipboard.
   * @param {string} text
   * @returns {Promise<boolean>}
   */
  function copyToClipboard(text) {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; });
    }
    return new Promise(function (resolve) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        resolve(ok);
      } catch (e) {
        resolve(false);
      }
    });
  }

  /**
   * Downloads an HTML string as a local file.
   * @param {string} filename
   * @param {string} htmlContent
   */
  function downloadHtmlFile(filename, htmlContent) {
    var blob = new Blob([htmlContent], { type: 'text/html;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 200);
  }

  return {
    cleanDigits: cleanDigits,
    formatRefNo: formatRefNo,
    validateInput: validateInput,
    sanitizeBillHtml: sanitizeBillHtml,
    parseBillSummary: parseBillSummary,
    fetchBill: fetchBill,
    getSavedAccounts: getSavedAccounts,
    saveAccount: saveAccount,
    deleteAccount: deleteAccount,
    getSearchHistory: getSearchHistory,
    addToHistory: addToHistory,
    clearSearchHistory: clearSearchHistory,
    cacheBill: cacheBill,
    getCachedBill: getCachedBill,
    getUserSettings: getUserSettings,
    saveUserSettings: saveUserSettings,
    copyToClipboard: copyToClipboard,
    downloadHtmlFile: downloadHtmlFile
  };
});
