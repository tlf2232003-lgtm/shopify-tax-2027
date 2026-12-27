(function () {
  'use strict';

  var REGION_META = {
    US: { label: 'United States', currency: 'USD', sym: '$', standardRate: 0.0035, plusRate: 0.0025 },
    EU: { label: 'European Union', currency: 'EUR', sym: '€', standardRate: 0.0025, plusRate: 0.0015 },
    UK: { label: 'United Kingdom', currency: 'GBP', sym: '£', standardRate: 0.0025, plusRate: 0.0015 },
    CA: { label: 'Canada', currency: 'CAD', sym: 'C$', standardRate: 0.0025, plusRate: 0.0015 }
  };

  var SAMPLE_API_CODE = [
    '// Synthetic Shopify Admin API audit sample (never real tokens)',
    'const headers = { "X-Shopify-Access-Token": "DEMO_SHPAT_NOT_A_REAL_TOKEN" };',
    '',
    '// Cross-version cutoff (Dec 1, 2026 public apps / Jan 1, 2027 non-public apps)',
    'const CHECKOUT_Q = `query { abandonedCheckouts(first: 10) { nodes { abandonedCheckoutUrl } } }`;',
    '',
    '// Upgrade-gated 2027-01 breaking changes (safe on 2026-10 until upgrading to 2027-01+)',
    'const DISC_Q = `query { automaticDiscounts(first: 20) { nodes { id } } }`;',
    'const MKT_M = `mutation { marketCurrencySettingsUpdate(marketId: "gid://shopify/Market/1") { userErrors { message } } }`;',
    'const ORD_M = `mutation { orderCreate(order: { sourceIdentifier: "very-long-external-id-check-255-limit" }) { order { id } } }`;',
    'fetch("https://example.invalid/admin/api/2027-01/gift_cards.json", {',
    '  method: "POST",',
    '  body: JSON.stringify({ gift_card: { initial_value: "50.00", line_item_id: 12345 } })',
    '});'
  ].join('\n');

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function clampNonNeg(val, fallback) {
    var n = Number(val);
    if (!Number.isFinite(n) || n < 0) return fallback;
    return n;
  }

  function fmtCur(val, sym) {
    return (sym || '$') + (Number(val) || 0).toFixed(2);
  }

  function redactSecrets(line) {
    return String(line || '')
      .replace(/\bshp(?:at|ca|ua|ss)_[a-zA-Z0-9_-]{8,}\b/g, 'shp_[REDACTED]')
      .replace(/\b(X-Shopify-Access-Token["']?\s*[:=]\s*["']?)([^\s"',}]+)/gi, '$1[REDACTED]');
  }

  function calculateShopifyTax(input) {
    var reg = REGION_META[input.region] || REGION_META.US;
    var isPlus = input.planTier === 'plus';
    var isLegacy = input.storeCohort === 'legacy';
    var under25m = input.under25m !== 'no';
    var rate = isPlus ? reg.plusRate : reg.standardRate;
    var threshold = 100000;
    var perOrderCap = 0.99;
    var hasAnnualCap = isLegacy && under25m;
    var annualCap = hasAnnualCap ? 5000 : Infinity;

    var prior = clampNonNeg(input.priorLifetimeSales, 0);
    var taxableSales = clampNonNeg(input.taxableRegionSales, 0);
    var excludedSales = clampNonNeg(input.excludedSales, 0);
    var total2027Sales = taxableSales + excludedSales;
    var aov = Math.max(1, clampNonNeg(input.avgOrderValue, 100));

    // Portion of 2027 global sales that occurs above the 100,000 lifetime threshold
    var remainingFree = Math.max(0, threshold - prior);
    var overThresholdGlobal2027 = Math.max(0, total2027Sales - remainingFree);
    var taxableShare = total2027Sales > 0 ? (taxableSales / total2027Sales) : 0;
    var billedSales2027 = overThresholdGlobal2027 * taxableShare;

    // Apply 0.99 per-order cap
    var rawFeePerOrder = aov * rate;
    var cappedFeePerOrder = Math.min(rawFeePerOrder, perOrderCap);
    var orderCapTriggered = rawFeePerOrder > perOrderCap;
    var billedOrders = billedSales2027 / aov;
    var feeBeforeAnnualCap = billedOrders * cappedFeePerOrder;
    var annualCapTriggered = hasAnnualCap && feeBeforeAnnualCap > annualCap;
    var finalFee2027 = Math.min(feeBeforeAnnualCap, annualCap);

    // Compare against pre-2027 annual-reset rule (only differed for legacy stores)
    var oldFee;
    if (isLegacy) {
      var oldOverGlobal = Math.max(0, total2027Sales - threshold);
      var oldBilledSales = oldOverGlobal * taxableShare;
      var oldRaw = (oldBilledSales / aov) * cappedFeePerOrder;
      oldFee = Math.min(oldRaw, annualCap);
    } else {
      oldFee = finalFee2027; // Post-May-13-2026 stores were already lifetime cumulative
    }

    return {
      region: reg,
      isPlus: isPlus,
      isLegacy: isLegacy,
      rate: rate,
      ratePct: (rate * 100).toFixed(2) + '%',
      priorLifetimeSales: prior,
      total2027Sales: total2027Sales,
      endingLifetimeSales: prior + total2027Sales,
      remainingFreeAtStart: remainingFree,
      billedSales2027: billedSales2027,
      billedOrders: billedOrders,
      rawFeePerOrder: rawFeePerOrder,
      cappedFeePerOrder: cappedFeePerOrder,
      orderCapTriggered: orderCapTriggered,
      hasAnnualCap: hasAnnualCap,
      annualCap: hasAnnualCap ? annualCap : null,
      annualCapTriggered: annualCapTriggered,
      finalFee2027: finalFee2027,
      oldAnnualResetFee: oldFee,
      deltaVsOldReset: finalFee2027 - oldFee
    };
  }

  function scanOneApiFile(filename, content) {
    var findings = [];
    var lines = String(content || '').split(/\r?\n/);

    for (var i = 0; i < lines.length; i++) {
      var raw = lines[i];
      var lineNum = i + 1;
      var snippet = redactSecrets(raw.trim()).slice(0, 140);

      // Track 2: Cross-version cutoff (abandonedCheckoutUrl)
      if (/\babandonedCheckoutUrl\b/.test(raw)) {
        findings.push({
          file: filename,
          line: lineNum,
          track: 'CROSS-VERSION',
          severity: 'CRITICAL',
          rule: 'abandonedCheckoutUrl requires Level 2 Protected Customer Data',
          snippet: snippet,
          remediation: 'Requires all 4 Level 2 permissions (name, email, phone, address) across all API versions. Public apps enforced 2026-12-01; non-public apps deadline 2027-01-01 (Partner custom apps default-granted; merchant custom apps need Grow+).'
        });
      }

      // Track 1: Upgrade-gated 2027-01+ changes
      if (/\bautomaticDiscounts\b/.test(raw)) {
        findings.push({
          file: filename,
          line: lineNum,
          track: '2027-01 UPGRADE',
          severity: 'HIGH',
          rule: 'Removed field: automaticDiscounts',
          snippet: snippet,
          remediation: 'Applies only when upgrading to 2027-01+ (2026-10 unaffected on Jan 1). Replace with discountNodes(query: "method:automatic").'
        });
      }

      if (/\bmarketCurrencySettingsUpdate\b/.test(raw)) {
        findings.push({
          file: filename,
          line: lineNum,
          track: '2027-01 UPGRADE',
          severity: 'HIGH',
          rule: 'Removed mutation: marketCurrencySettingsUpdate',
          snippet: snippet,
          remediation: 'Removed in 2027-01 (already returned errors since 2025-04 deprecation). Migrate to marketCreate / marketUpdate.'
        });
      }

      if (/\bsourceIdentifier\b|\bsource_identifier\b/.test(raw) && /orderCreate|\/orders\.json|order/i.test(lines.slice(Math.max(0, i - 3), Math.min(lines.length, i + 4)).join('\n'))) {
        findings.push({
          file: filename,
          line: lineNum,
          track: '2027-01 UPGRADE',
          severity: 'MEDIUM',
          rule: 'Order source identifier 255-char limit in 2027-01',
          snippet: snippet,
          remediation: 'In 2027-01+, values > 255 chars are rejected (GraphQL returns INVALID; REST POST /orders.json returns 422). Validate/truncate length <= 255 before upgrading.'
        });
      }

      if (/\bline_item_id\b/.test(raw) && /gift_card/i.test(lines.slice(Math.max(0, i - 4), Math.min(lines.length, i + 4)).join('\n'))) {
        findings.push({
          file: filename,
          line: lineNum,
          track: '2027-01 UPGRADE',
          severity: 'MEDIUM',
          rule: 'REST Gift Card line_item_id read-only in 2027-01',
          snippet: snippet,
          remediation: 'In 2027-01+, REST Gift Card line_item_id is read-only and ignored without error on create/update. Remove write assumptions before upgrading.'
        });
      }
    }
    return findings;
  }

  function scanApiFiles(entries) {
    var findings = [];
    (entries || []).forEach(function (e) {
      findings = findings.concat(scanOneApiFile(e.name || 'pasted-code', e.content || ''));
    });
    var crossVersion = findings.filter(function (f) { return f.track === 'CROSS-VERSION'; }).length;
    var upgradeGated = findings.filter(function (f) { return f.track === '2027-01 UPGRADE'; }).length;
    return { findings: findings, counts: { total: findings.length, crossVersion: crossVersion, upgradeGated: upgradeGated } };
  }

  function buildMarkdownReport(tax, apiScan) {
    var sym = tax.region.sym;
    var lines = [
      '# ShopifyTax2027 — Offline Tax Fee & Admin API Audit Report (Redacted)',
      '',
      '- **Generated locally (zero upload)**: ' + new Date().toISOString().slice(0, 10),
      '- **Store Cohort**: ' + (tax.isLegacy ? 'Legacy (created before 2026-05-13)' : 'Created on/after 2026-05-13 (already lifetime, no annual cap)'),
      '- **Plan & Region**: ' + (tax.isPlus ? 'Shopify Plus' : 'Basic / Grow / Advanced') + ' — ' + tax.region.label + ' (' + tax.region.currency + ', rate ' + tax.ratePct + ')',
      '- **Estimated 2027 Shopify Tax Fee**: ' + fmtCur(tax.finalFee2027, sym) + (tax.isLegacy ? ' (vs. ' + fmtCur(tax.oldAnnualResetFee, sym) + ' under old annual-reset rule; delta +' + fmtCur(tax.deltaVsOldReset, sym) + ')' : ' (unchanged rule)'),
      '- **Per-Order 0.99 Cap Triggered**: ' + (tax.orderCapTriggered ? 'Yes (' + fmtCur(tax.cappedFeePerOrder, sym) + '/order)' : 'No (' + fmtCur(tax.rawFeePerOrder, sym) + '/order)'),
      '- **5,000/Region Annual Cap**: ' + (tax.hasAnnualCap ? (tax.annualCapTriggered ? 'Applied (capped at 5,000)' : 'Eligible (< 5,000)') : 'Not applicable'),
      '',
      '## Admin API Findings (' + apiScan.counts.total + ' total)',
      '- Cross-version `abandonedCheckoutUrl` hits (Dec 1, 2026 public / Jan 1, 2027 non-public): ' + apiScan.counts.crossVersion,
      '- Upgrade-gated `2027-01` hits (safe on `2026-10` until upgrading): ' + apiScan.counts.upgradeGated,
      '',
      '## Official Sources',
      '- https://help.shopify.com/en/manual/taxes/shopify-tax/pricing',
      '- https://shopify.dev/changelog/release-notes/2027-01.md'
    ];
    return lines.join('\n');
  }

  function buildIcsCalendar() {
    return [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//ShopifyTax2027//Offline Compliance Pack//EN',
      'CALSCALE:GREGORIAN',
      'BEGIN:VEVENT',
      'UID:shtx-20270101-tax@shopifytax2027.local',
      'DTSTAMP:20261227T000000Z',
      'DTSTART;VALUE=DATE:20270101',
      'DTEND;VALUE=DATE:20270102',
      'SUMMARY:Shopify Tax Lifetime 100,000 Threshold & Non-Public App abandonedCheckoutUrl Cutoff',
      'DESCRIPTION:1) Legacy stores (< 2026-05-13) switch from annual reset to lifetime 100,000 global sales threshold for Shopify Tax. 2) Non-public apps require all 4 Level 2 Protected Customer Data permissions for abandonedCheckoutUrl.',
      'END:VEVENT',
      'END:VCALENDAR',
      ''
    ].join('\r\n');
  }

  function downloadFile(filename, content, mimeType) {
    var blob = new Blob([content], { type: mimeType });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function initBrowser() {
    if (typeof document === 'undefined') return;
    var cfg = window.APP_CONFIG || {
      productName: 'ShopifyTax2027',
      priceUsd: 19,
      priceProvisional: true,
      proPreunlocked: false,
      checkoutUrl: 'https://soldevtools.sell.app',
      unlockPrefix: 'SHTX-PRO-'
    };
    var aff = window.APP_AFFILIATES || { disclosure: '' };
    var el = function (id) { return document.getElementById(id); };

    var proUnlocked = Boolean(cfg.proPreunlocked);
    var storageKey = 'shtx_pro_unlocked_v1';
    try {
      if (window.localStorage && window.localStorage.getItem(storageKey) === '1') proUnlocked = true;
    } catch (_) {}

    if (el('affiliateDisclosure') && aff.disclosure) el('affiliateDisclosure').textContent = aff.disclosure;
    if (el('checkoutLink') && cfg.checkoutUrl) el('checkoutLink').href = cfg.checkoutUrl;
    if (el('proPriceBadge')) {
      el('proPriceBadge').textContent = 'Pro $' + cfg.priceUsd + ' one-time' + (cfg.priceProvisional ? ' (provisional)' : '');
    }

    function updateProUi() {
      var disabled = !proUnlocked;
      el('btnExportMd').disabled = disabled;
      el('btnExportJson').disabled = disabled;
      el('btnExportIcs').disabled = disabled;
      if (proUnlocked) {
        el('proStatus').textContent = 'Pro Offline Merchant & Dev Pack unlocked — redacted .md, .json, and .ics exports are ready.';
        if (el('proUnlockRow')) el('proUnlockRow').style.display = 'none';
      } else {
        el('proStatus').textContent = 'Enter unlock code (' + cfg.unlockPrefix + 'XXXX) to enable offline .md, .json, and .ics exports.';
      }
    }

    var uploadedFiles = [];
    var latest = null;

    function render() {
      var tax = calculateShopifyTax({
        storeCohort: el('storeCohort').value,
        planTier: el('planTier').value,
        region: el('region').value,
        under25m: el('under25m').value,
        priorLifetimeSales: el('priorLifetimeSales').value,
        avgOrderValue: el('avgOrderValue').value,
        taxableRegionSales: el('taxableRegionSales').value,
        excludedSales: el('excludedSales').value
      });

      var sym = tax.region.sym;
      el('taxKpiGrid').innerHTML =
        '<div class="kpi"><div class="label">Effective Rate</div><div class="val info">' + escapeHtml(tax.ratePct) + '</div><div class="sub">' + (tax.isPlus ? 'Shopify Plus' : 'Basic/Grow/Adv') + ' &middot; ' + escapeHtml(tax.region.currency) + '</div></div>' +
        '<div class="kpi"><div class="label">2027 Billed Sales</div><div class="val">' + fmtCur(tax.billedSales2027, sym) + '</div><div class="sub">Tax-enabled region above 100K</div></div>' +
        '<div class="kpi"><div class="label">Est. 2027 Tax Fee</div><div class="val ' + (tax.finalFee2027 > 0 ? 'warn' : 'ok') + '">' + fmtCur(tax.finalFee2027, sym) + '</div><div class="sub">Max ' + sym + '0.99/order applied</div></div>' +
        '<div class="kpi"><div class="label">Delta vs. Old Reset</div><div class="val ' + (tax.deltaVsOldReset > 0 ? 'danger' : 'ok') + '">+' + fmtCur(tax.deltaVsOldReset, sym) + '</div><div class="sub">' + (tax.isLegacy ? 'Impact of losing annual reset' : 'Already lifetime cumulative') + '</div></div>';

      if (!tax.isLegacy) {
        el('taxAlertContainer').innerHTML = '<div class="alert ok"><strong>Post-May 13, 2026 Store:</strong> Already uses the lifetime 100,000 cumulative threshold with no annual 5,000 cap, so Jan 1, 2027 does not change your threshold rule.</div>';
      } else if (tax.deltaVsOldReset > 0) {
        el('taxAlertContainer').innerHTML = '<div class="alert warn"><strong>Legacy Store Threshold Change:</strong> Because prior lifetime sales (' + fmtCur(tax.priorLifetimeSales, sym) + ') no longer reset on Jan 1, 2027, estimated 2027 fees increase by <strong>' + fmtCur(tax.deltaVsOldReset, sym) + '</strong> compared to the old annual-reset rule.</div>';
      } else {
        el('taxAlertContainer').innerHTML = '<div class="alert ok"><strong>No Fee Increase Yet:</strong> Under your current inputs, the Jan 1, 2027 lifetime threshold change adds ' + fmtCur(0, sym) + ' in 2027.</div>';
      }

      el('taxDetailBody').innerHTML =
        '<tr><td>Remaining 100,000 Free Allowance at Start of 2027</td><td class="mono">' + fmtCur(tax.remainingFreeAtStart, sym) + '</td></tr>' +
        '<tr><td>Ending Lifetime Global Sales (All Channels)</td><td class="mono">' + fmtCur(tax.endingLifetimeSales, sym) + '</td></tr>' +
        '<tr><td>Fee per Billed Order (0.99 Cap)</td><td class="mono">' + fmtCur(tax.cappedFeePerOrder, sym) + (tax.orderCapTriggered ? ' (capped from ' + fmtCur(tax.rawFeePerOrder, sym) + ')' : '') + '</td></tr>' +
        '<tr><td>Legacy 5,000 / Region Annual Cap</td><td>' + (tax.hasAnnualCap ? (tax.annualCapTriggered ? '<span class="pill free">Applied (5,000 max)</span>' : 'Eligible (not reached)') : 'Not applicable') + '</td></tr>';

      // Part B: Admin API scanner
      var entries = uploadedFiles.slice();
      var pasted = el('codeInput').value;
      if (pasted.trim()) entries.unshift({ name: 'pasted-code', content: pasted });
      var apiScan = scanApiFiles(entries);

      el('apiKpiGrid').innerHTML =
        '<div class="kpi"><div class="label">Total API Findings</div><div class="val ' + (apiScan.counts.total ? 'warn' : 'ok') + '">' + apiScan.counts.total + '</div><div class="sub">Across ' + entries.length + ' file(s)</div></div>' +
        '<div class="kpi"><div class="label">Cross-Version Cutoff</div><div class="val ' + (apiScan.counts.crossVersion ? 'danger' : 'ok') + '">' + apiScan.counts.crossVersion + '</div><div class="sub">abandonedCheckoutUrl (all versions)</div></div>' +
        '<div class="kpi"><div class="label">Upgrade-Gated 2027-01</div><div class="val ' + (apiScan.counts.upgradeGated ? 'info' : 'ok') + '">' + apiScan.counts.upgradeGated + '</div><div class="sub">Safe on 2026-10 until upgrade</div></div>';

      if (!entries.length) {
        el('apiFindingsBody').innerHTML = '<tr><td colspan="5" class="muted">Paste code or load the sample snippet above to scan.</td></tr>';
      } else if (!apiScan.findings.length) {
        el('apiFindingsBody').innerHTML = '<tr><td colspan="5" class="muted">Clean scan — 0 Admin API 2027-01 or abandonedCheckoutUrl hits found.</td></tr>';
      } else {
        el('apiFindingsBody').innerHTML = apiScan.findings.map(function (f) {
          var pill = f.track === 'CROSS-VERSION' ? 'billable' : 'batch';
          return '<tr>' +
            '<td class="mono">' + escapeHtml(f.file) + ':' + f.line + '</td>' +
            '<td><span class="pill ' + pill + '">' + escapeHtml(f.track) + '</span></td>' +
            '<td><strong>' + escapeHtml(f.rule) + '</strong></td>' +
            '<td class="mono">' + escapeHtml(f.snippet) + '</td>' +
            '<td>' + escapeHtml(f.remediation) + '</td>' +
          '</tr>';
        }).join('');
      }

      latest = { tax: tax, apiScan: apiScan };
    }

    ['storeCohort', 'planTier', 'region', 'under25m', 'priorLifetimeSales', 'avgOrderValue', 'taxableRegionSales', 'excludedSales', 'codeInput'].forEach(function (id) {
      var node = el(id);
      if (!node) return;
      node.addEventListener('input', render);
      node.addEventListener('change', render);
    });

    el('btnPresetLegacy50k').addEventListener('click', function () {
      el('storeCohort').value = 'legacy'; el('planTier').value = 'standard'; el('region').value = 'US'; el('under25m').value = 'yes';
      el('priorLifetimeSales').value = 120000; el('avgOrderValue').value = 100; el('taxableRegionSales').value = 50000; el('excludedSales').value = 0;
      render();
    });
    el('btnPresetPlusHighAov').addEventListener('click', function () {
      el('storeCohort').value = 'legacy'; el('planTier').value = 'plus'; el('region').value = 'US'; el('under25m').value = 'yes';
      el('priorLifetimeSales').value = 500000; el('avgOrderValue').value = 500; el('taxableRegionSales').value = 200000; el('excludedSales').value = 50000;
      render();
    });
    el('btnPresetCrossing').addEventListener('click', function () {
      el('storeCohort').value = 'legacy'; el('planTier').value = 'standard'; el('region').value = 'EU'; el('under25m').value = 'yes';
      el('priorLifetimeSales').value = 70000; el('avgOrderValue').value = 80; el('taxableRegionSales').value = 60000; el('excludedSales').value = 10000;
      render();
    });

    el('btnLoadApiSample').addEventListener('click', function () {
      el('codeInput').value = SAMPLE_API_CODE; render();
    });
    el('btnClearApi').addEventListener('click', function () {
      el('codeInput').value = ''; uploadedFiles = []; el('apiFileStatus').textContent = ''; render();
    });
    el('apiFileInput').addEventListener('change', function (e) {
      var files = Array.prototype.slice.call(e.target.files || []);
      if (!files.length) return;
      uploadedFiles = [];
      var left = files.length;
      files.forEach(function (file) {
        var r = new FileReader();
        r.onload = function () {
          uploadedFiles.push({ name: file.name, content: String(r.result || '') });
          left--;
          if (left === 0) {
            el('apiFileStatus').textContent = 'Loaded ' + uploadedFiles.length + ' local file(s) (zero upload).';
            render();
          }
        };
        r.readAsText(file);
      });
    });

    el('btnUnlockPro').addEventListener('click', function () {
      var val = (el('unlockCode').value || '').trim().toUpperCase();
      var prefix = (cfg.unlockPrefix || 'SHTX-PRO-').toUpperCase();
      if (val.startsWith(prefix) && val.length >= prefix.length + 4) {
        proUnlocked = true;
        try { if (window.localStorage) window.localStorage.setItem(storageKey, '1'); } catch (_) {}
        updateProUi();
      } else {
        el('proStatus').textContent = 'Invalid code format. Expected ' + prefix + 'XXXX.';
      }
    });

    el('btnExportMd').addEventListener('click', function () {
      if (!proUnlocked || !latest) return;
      downloadFile('shopifytax2027-audit.md', buildMarkdownReport(latest.tax, latest.apiScan), 'text/markdown;charset=utf-8');
    });
    el('btnExportJson').addEventListener('click', function () {
      if (!proUnlocked || !latest) return;
      downloadFile('shopifytax2027-snapshot.json', JSON.stringify(latest, null, 2), 'application/json;charset=utf-8');
    });
    el('btnExportIcs').addEventListener('click', function () {
      if (!proUnlocked) return;
      downloadFile('shopify-2027-deadlines.ics', buildIcsCalendar(), 'text/calendar;charset=utf-8');
    });

    updateProUi();
    render();
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      REGION_META: REGION_META,
      redactSecrets: redactSecrets,
      calculateShopifyTax: calculateShopifyTax,
      scanApiFiles: scanApiFiles,
      buildMarkdownReport: buildMarkdownReport,
      buildIcsCalendar: buildIcsCalendar
    };
  } else {
    initBrowser();
  }
})();
