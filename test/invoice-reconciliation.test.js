const assert = require('node:assert/strict');
const test = require('node:test');

const invoice = require('../lib/invoice');
const ledger = require('../lib/ledger');
const orders = require('../lib/orders');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');

const mixedSlabItems = [
  { id: 1, sku: 'RICE', name: 'Rice', hsn: '1006', qty: 2, price: 300 },
  { id: 2, sku: 'GHEE', name: 'Ghee', hsn: '0405', qty: 1, price: 600 },
  { id: 3, sku: 'TEA', name: 'Tea', hsn: '0902', qty: 1, price: 800 }
];

const smallItems = [
  { id: 4, name: 'Sample A', qty: 1, price: 0.03 },
  { id: 5, name: 'Sample B', qty: 1, price: 0.03 },
  { id: 6, name: 'Sample C', qty: 1, price: 0.03 }
];

function recordOrder(db, items, coupon, totals, details = {}) {
  return orders.add(db, {
    date: '2021-11-15',
    items,
    coupon,
    subtotal: totals.subtotal,
    discount: totals.discount,
    tax: totals.tax,
    total: totals.total,
    ...details
  });
}

test('checkout caps SAVE10, apportions it across HSN slabs, and splits an odd paisa of GST', function () {
  const { lines, ...totals } = pricing.computeTotals(mixedSlabItems, 'SAVE10');

  assert.deepEqual(totals, {
    subtotal: 2000, discount: 150, taxable: 1850, tax: 227.55,
    cgst: 113.78, sgst: 113.77, total: 2077.55
  });
  assert.deepEqual(lines, [
    {
      id: 1, name: 'Rice', hsn: '1006', gstPercent: 5,
      gross: 600, discount: 45, taxable: 555, tax: 27.75, net: 582.75
    },
    {
      id: 2, name: 'Ghee', hsn: '0405', gstPercent: 12,
      gross: 600, discount: 45, taxable: 555, tax: 66.60, net: 621.60
    },
    {
      id: 3, name: 'Tea', hsn: '0902', gstPercent: 18,
      gross: 800, discount: 60, taxable: 740, tax: 133.20, net: 873.20
    }
  ]);
});

test('mixed HSN invoice matches the Khata charge and checkout GST with capped SAVE10', function () {
  const db = { nextOrderId: 1, orders: [], customers: [{ id: 1, name: 'Pat', creditLimit: 5000 }] };
  const billed = pricing.computeTotals(mixedSlabItems, 'SAVE10');
  const charge = ledger.chargeOrderToKhata(db, 1, billed.total);
  const order = recordOrder(db, mixedSlabItems, 'SAVE10', billed, {
    customer: 'Pat', customerId: 1, paymentMode: 'khata'
  });

  assert.equal(charge.ok, true);
  assert.equal(charge.customer.balance, 2077.55);
  assert.equal(order.total, 2077.55);
  assert.equal(order.tax, 227.55);

  const { rows, ...figures } = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures, {
    subtotal: 2000, discount: 150, tax: 227.55, cgst: 113.78, sgst: 113.77, total: 2077.55
  });
  assert.deepEqual(rows, [
    { name: 'Rice', sku: 'RICE', hsn: '1006', qty: 2, price: 300, gstPercent: 5, line: 600, lineTax: 27.75 },
    { name: 'Ghee', sku: 'GHEE', hsn: '0405', qty: 1, price: 600, gstPercent: 12, line: 600, lineTax: 66.60 },
    { name: 'Tea', sku: 'TEA', hsn: '0902', qty: 1, price: 800, gstPercent: 18, line: 800, lineTax: 133.20 }
  ]);

  const html = invoice.render(order);
  assert.match(html, /<td class="r">5%<\/td><td class="r">₹27\.75<\/td>/);
  assert.match(html, /<td class="r">12%<\/td><td class="r">₹66\.60<\/td>/);
  assert.match(html, /<td class="r">18%<\/td><td class="r">₹133\.20<\/td>/);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹227\.55/);
  assert.match(html, /Coupon Discount \(SAVE10\).*?-₹150\.00/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹2077\.55/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
  const reconciliation = reports.getGstReconciliation(db);
  assert.equal(reconciliation.mismatchCount, 0);
  assert.equal(reconciliation.rows[0].matched, true);
});

test('invoice honors decimal, zero, and whole percentage rates and the unknown HSN fallback', function () {
  const items = [
    { id: 1, name: 'Decimal rate', hsn: '0405', qty: 1, price: 100, gstRate: 0.05 },
    { id: 2, name: 'Zero rate', hsn: '0902', qty: 1, price: 100, gstRate: 0 },
    { id: 3, name: 'Whole percentage', hsn: '0405', qty: 1, price: 100, gstRate: 5 },
    { id: 4, name: 'Unknown HSN', hsn: '9999', qty: 1, price: 100 }
  ];
  const billed = pricing.computeTotals(items, '');
  const printed = invoice.computeInvoiceFigures({ items });

  assert.deepEqual(billed.lines.map(({ gstPercent, tax }) => [gstPercent, tax]), [
    [5, 5], [0, 0], [5, 5], [18, 18]
  ]);
  assert.deepEqual(printed.rows.map(({ gstPercent, lineTax }) => [gstPercent, lineTax]), [
    [5, 5], [0, 0], [5, 5], [18, 18]
  ]);
  assert.equal(billed.total, 428);
  assert.equal(printed.tax, 28);
  assert.equal(printed.total, 428);
});

test('invoice applies an eligible flat coupon before calculating GST', function () {
  const items = [{ name: 'Tea', hsn: '0902', qty: 1, price: 300 }];
  const billed = pricing.computeTotals(items, 'FLAT50');
  const printed = invoice.computeInvoiceFigures({ items, coupon: 'FLAT50' });

  assert.deepEqual([billed.discount, billed.tax, billed.total], [50, 45, 295]);
  assert.deepEqual([printed.discount, printed.tax, printed.total], [50, 45, 295]);
});

test('invoice ignores expired and below-minimum coupons like checkout', function () {
  const cases = [
    { coupon: 'DIWALI20', price: 1000, billedTotal: 1180 },
    { coupon: 'FLAT50', price: 20, billedTotal: 23.60 }
  ];

  for (const { coupon, price, billedTotal } of cases) {
    const items = [{ name: 'Tea', hsn: '0902', qty: 1, price }];
    const billed = pricing.computeTotals(items, coupon);
    const printed = invoice.computeInvoiceFigures({ items, coupon });

    assert.deepEqual([billed.discount, billed.total], [0, billedTotal], coupon);
    assert.deepEqual([printed.discount, printed.total], [0, billedTotal], coupon);
  }
});

test('invoice sums per-line GST to match the checkout rounding and GST split', function () {
  const db = { nextOrderId: 1, orders: [] };
  const billed = pricing.computeTotals(smallItems, '');
  const order = recordOrder(db, smallItems, '', billed);
  const printed = invoice.computeInvoiceFigures(order);

  assert.deepEqual(billed.lines.map((line) => line.tax), [0.01, 0.01, 0.01]);
  assert.deepEqual(printed.rows.map((row) => row.lineTax), [0.01, 0.01, 0.01]);
  assert.deepEqual([billed.tax, billed.cgst, billed.sgst, billed.total], [0.03, 0.02, 0.01, 0.12]);
  assert.deepEqual([printed.tax, printed.cgst, printed.sgst, printed.total], [0.03, 0.02, 0.01, 0.12]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('CURRENT BEHAVIOUR: reconciliation flags a stored GST-only mismatch without an invoice notice', function () {
  const db = { nextOrderId: 1, orders: [] };
  const items = [{ name: 'Tea', hsn: '0902', qty: 1, price: 300 }];
  const billed = pricing.computeTotals(items, 'WELCOME');
  const order = recordOrder(db, items, 'WELCOME', { ...billed, tax: 54 });

  assert.deepEqual(reports.getGstReconciliation(db), {
    totalChecked: 1,
    mismatchCount: 1,
    totalDelta: 0,
    rows: [{
      orderId: 1, date: '2021-11-15', customer: 'Walk-in', coupon: 'WELCOME',
      ledgerSubtotal: 300, ledgerDiscount: 15, ledgerTax: 54, ledgerTotal: 336.30,
      invoiceDiscount: 15, invoiceTax: 51.30, invoiceTotal: 336.30, delta: 0, matched: false
    }]
  });
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('reconciliation sums absolute total differences and skips cancelled orders', function () {
  const db = { nextOrderId: 1, orders: [] };
  const matchingItems = [{ name: 'Tea', hsn: '0902', qty: 1, price: 100 }];
  const mixedBilled = pricing.computeTotals(mixedSlabItems, 'SAVE10');
  const smallBilled = pricing.computeTotals(smallItems, '');
  const storedMismatch = { ...mixedBilled, total: 2031.10 };
  recordOrder(db, matchingItems, '', pricing.computeTotals(matchingItems, ''));
  const higherInvoice = recordOrder(db, mixedSlabItems, 'SAVE10', storedMismatch);
  const lowerInvoice = recordOrder(db, smallItems, '', { ...smallBilled, total: 0.13 });
  recordOrder(db, mixedSlabItems, 'SAVE10', storedMismatch, { status: 'cancelled' });

  const { rows, ...summary } = reports.getGstReconciliation(db);
  assert.deepEqual(summary, { totalChecked: 3, mismatchCount: 2, totalDelta: 46.46 });
  assert.deepEqual(rows.map(({ orderId, delta, matched }) => [orderId, delta, matched]), [
    [1, 0, true], [2, 46.45, false], [3, -0.01, false]
  ]);
  assert.match(invoice.render(higherInvoice), /differs from Order Ledger recorded total \(₹2031\.10\) by \+₹46\.45\./);
  assert.match(invoice.render(lowerInvoice), /differs from Order Ledger recorded total \(₹0\.13\) by -₹0\.01\./);
});
