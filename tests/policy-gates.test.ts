// Unit tests for the deterministic policy gates (services/policy-gates.ts).
//
// The gates read account data through core/queries.ts (Supabase). Here that
// module is replaced with an in-memory fake, so each test sets up exactly the
// customer, transactions, disputes and EMIs it needs and then calls the gate
// through the same tool object the agents call. policy-gates.ts itself is not
// modified or mocked.
import { test, describe, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';

const db = {
  customer: undefined as Record<string, unknown> | undefined,
  transactions: [] as Record<string, unknown>[],
  disputes: [] as Record<string, unknown>[],
  emis: [] as Record<string, unknown>[],
};

mock.module('../core/queries.ts', {
  exports: {
    getCustomer: async () => db.customer,
    getTransactions: async () => db.transactions,
    getDisputes: async () => db.disputes,
    getActiveEmis: async () => db.emis,
    getPaymentSummary: async () => ({ total: 0, on_time_pct: 0 }),
    getFeesAndCharges: async () => [],
    getRecentWaivers: async () => [],
  },
});

const { POLICY_TOOLS } = await import('../services/policy-gates.ts');

async function gate(name: string, args: Record<string, unknown>) {
  const tool = POLICY_TOOLS.find((t) => t.name === name);
  assert.ok(tool, `no policy tool named ${name}`);
  return JSON.parse(await tool.execute({ customer_id: 1, ...args }));
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const txn = (id: string, fields: Record<string, unknown> = {}) => ({
  id, merchant: 'Amazon', amount: 1000, status: 'SUCCESS', category: 'Shopping', timestamp: ago(5 * DAY), ...fields,
});

beforeEach(() => {
  db.customer = {
    id: 1, card_status: 'active', credit_limit: 100_000, cibil_score: 750, minimum_due: null, due_date: null,
  };
  db.transactions = [];
  db.disputes = [];
  db.emis = [];
});

// ── Duplicate charge (POL-001) ────────────────────────────────────────
describe('duplicate-charge gate', () => {
  const check = (transaction_id?: string) => gate('check_duplicate_refund_eligibility', { transaction_id });

  test('same merchant and amount within 24 hours is a confirmed duplicate', async () => {
    db.transactions = [txn('t1'), txn('t2', { timestamp: ago(5 * DAY - 2 * HOUR) })];
    const v = await check('t1');
    assert.equal(v.eligible, true);
    assert.deepEqual(v.reason_codes, ['DUPLICATE_CONFIRMED']);
    assert.equal(v.facts_checked.duplicate_transaction_id, 't2');
  });

  test('amounts up to ₹1 apart still match; ₹2 apart do not', async () => {
    db.transactions = [txn('t1'), txn('t2', { amount: 1001, timestamp: ago(5 * DAY - HOUR) })];
    assert.equal((await check('t1')).eligible, true);

    db.transactions = [txn('t1'), txn('t2', { amount: 1002, timestamp: ago(5 * DAY - HOUR) })];
    const v = await check('t1');
    assert.equal(v.eligible, false);
    assert.deepEqual(v.reason_codes, ['NO_DUPLICATE_PAIR_FOUND']);
  });

  test('charges more than 24 hours apart are not a duplicate', async () => {
    db.transactions = [txn('t1'), txn('t2', { timestamp: ago(5 * DAY - 25 * HOUR) })];
    const v = await check('t1');
    assert.equal(v.eligible, false);
    assert.deepEqual(v.reason_codes, ['NO_DUPLICATE_PAIR_FOUND']);
  });

  test('three identical charges look like a subscription and are blocked', async () => {
    db.transactions = [
      txn('t1'), txn('t2', { timestamp: ago(5 * DAY - HOUR) }), txn('t3', { timestamp: ago(35 * DAY) }),
    ];
    const v = await check('t1');
    assert.equal(v.eligible, false);
    assert.deepEqual(v.reason_codes, ['POSSIBLE_RECURRING_SUBSCRIPTION_PATTERN']);
  });

  test('a charge older than 60 days is outside the reporting window', async () => {
    db.transactions = [txn('t1', { timestamp: ago(61 * DAY) }), txn('t2', { timestamp: ago(61 * DAY - HOUR) })];
    const v = await check('t1');
    assert.equal(v.eligible, false);
    assert.deepEqual(v.reason_codes, ['BEYOND_60_DAY_REPORTING_WINDOW']);
  });

  test('an open dispute on the charge blocks a new refund', async () => {
    db.transactions = [txn('t1'), txn('t2', { timestamp: ago(5 * DAY - HOUR) })];
    db.disputes = [{ id: 'd1', transaction_id: 't1', status: 'open' }];
    const v = await check('t1');
    assert.equal(v.eligible, false);
    assert.ok(v.reason_codes.includes('OPEN_DISPUTE_EXISTS'));
  });

  test('a charge that has not settled is not refundable', async () => {
    db.transactions = [txn('t1', { status: 'PENDING' }), txn('t2', { timestamp: ago(5 * DAY - HOUR) })];
    const v = await check('t1');
    assert.equal(v.eligible, false);
    assert.ok(v.reason_codes.includes('TRANSACTION_NOT_SETTLED'));
  });

  test('without a transaction id it asks for one', async () => {
    const v = await check(undefined);
    assert.equal(v.eligible, false);
    assert.equal(v.missing_evidence.length, 1);
    assert.match(v.missing_evidence[0], /^transaction_id/);
  });
});

// ── RBI limited liability for unauthorized transactions ──────────────
// Dates are local noon so the working-day count doesn't depend on timezone.
// 2 March 2026 is a Monday.
describe('fraud liability gate (RBI bands)', () => {
  const check = (transaction_date: string | undefined, reported_date: string, extra: Record<string, unknown> = {}) =>
    gate('check_fraud_liability_timing', { transaction_date, reported_date, ...extra });

  beforeEach(() => { db.customer = { ...db.customer, card_status: 'blocked' }; });

  test('reported within 3 working days: zero liability', async () => {
    const v = await check('2026-03-02T12:00:00', '2026-03-05T12:00:00'); // Mon -> Thu
    assert.equal(v.facts_checked.working_days_to_report, 3);
    assert.deepEqual(v.reason_codes, ['ZERO_LIABILITY_REPORTED_WITHIN_3_WORKING_DAYS']);
    assert.equal(v.eligible, true);
  });

  test('weekends do not count towards the 3 working days', async () => {
    const v = await check('2026-03-06T12:00:00', '2026-03-11T12:00:00'); // Fri -> Wed
    assert.equal(v.facts_checked.working_days_to_report, 3);
    assert.equal(v.eligible, true);
  });

  test('4 to 7 working days: limited liability', async () => {
    for (const [reported, days] of [['2026-03-06T12:00:00', 4], ['2026-03-11T12:00:00', 7]] as const) {
      const v = await check('2026-03-02T12:00:00', reported);
      assert.equal(v.facts_checked.working_days_to_report, days);
      assert.deepEqual(v.reason_codes, ['LIMITED_LIABILITY_REPORTED_4_TO_7_WORKING_DAYS']);
      assert.equal(v.eligible, false);
    }
  });

  test('more than 7 working days: per bank policy', async () => {
    const v = await check('2026-03-02T12:00:00', '2026-03-12T12:00:00');
    assert.equal(v.facts_checked.working_days_to_report, 8);
    assert.deepEqual(v.reason_codes, ['LIABILITY_BEYOND_7_WORKING_DAYS_PER_BANK_POLICY']);
    assert.equal(v.eligible, false);
  });

  test('an active card must be blocked first', async () => {
    db.customer = { ...db.customer, card_status: 'active' };
    const v = await check('2026-03-02T12:00:00', '2026-03-03T12:00:00');
    assert.ok(v.reason_codes.includes('CARD_MUST_BE_BLOCKED_IMMEDIATELY'));
    assert.match(v.required_next_step, /^URGENT: block_card FIRST/);
  });

  test('an FIR is required only above ₹1,00,000', async () => {
    const above = await check('2026-03-02T12:00:00', '2026-03-03T12:00:00', { disputed_amount: 100_001 });
    assert.ok(above.reason_codes.includes('FIR_REQUIRED_AMOUNT_ABOVE_1L'));
    const atLimit = await check('2026-03-02T12:00:00', '2026-03-03T12:00:00', { disputed_amount: 100_000 });
    assert.ok(!atLimit.reason_codes.includes('FIR_REQUIRED_AMOUNT_ABOVE_1L'));
  });

  test('a second fraud within 6 months flags a risk re-rating', async () => {
    db.disputes = [{ id: 'd1', reason: 'Unauthorized transaction', raised_on: ago(30 * DAY) }];
    const v = await check('2026-03-02T12:00:00', '2026-03-03T12:00:00');
    assert.ok(v.reason_codes.includes('REPEAT_FRAUD_6_MONTHS_RISK_RERATE'));
  });

  test('without the transaction date it asks for it before quoting liability', async () => {
    const v = await check(undefined, '2026-03-03T12:00:00');
    assert.equal(v.eligible, false);
    assert.equal(v.facts_checked.working_days_to_report, null);
    assert.match(v.missing_evidence[0], /^transaction_date/);
  });
});

// ── EMI conversion (POL-004) ──────────────────────────────────────────
describe('EMI conversion gate', () => {
  const check = (tenure_months?: number) =>
    gate('check_emi_conversion_eligibility', { transaction_id: 't1', tenure_months });

  beforeEach(() => { db.transactions = [txn('t1', { amount: 10_000, category: 'Electronics', timestamp: ago(10 * DAY) })]; });

  test('a settled ₹10,000 purchase from 10 days ago qualifies', async () => {
    const v = await check(6);
    assert.equal(v.eligible, true);
    assert.deepEqual(v.reason_codes, ['EMI_CONVERSION_QUALIFIED']);
  });

  test('the minimum amount is ₹2,500', async () => {
    db.transactions = [txn('t1', { amount: 2_500, timestamp: ago(10 * DAY) })];
    assert.equal((await check(6)).eligible, true);

    db.transactions = [txn('t1', { amount: 2_499, timestamp: ago(10 * DAY) })];
    const v = await check(6);
    assert.equal(v.eligible, false);
    assert.ok(v.reason_codes.includes('BELOW_MIN_AMOUNT_2500'));
  });

  test('must be requested within 30 days of the purchase', async () => {
    db.transactions = [txn('t1', { amount: 10_000, timestamp: ago(31 * DAY) })];
    const v = await check(6);
    assert.equal(v.eligible, false);
    assert.ok(v.reason_codes.includes('BEYOND_30_DAY_CONVERSION_WINDOW'));
  });

  test('fuel, cash advances, wallet loads and gold/jewellery are excluded', async () => {
    for (const category of ['Fuel', 'Cash Advance', 'Wallet Load', 'Gold', 'Jewellery']) {
      db.transactions = [txn('t1', { amount: 10_000, category, timestamp: ago(10 * DAY) })];
      const v = await check(6);
      assert.equal(v.eligible, false, category);
      assert.ok(v.reason_codes.includes('EXCLUDED_CATEGORY'), category);
    }
  });

  test('only 3, 6, 9, 12, 18 or 24 month tenures are allowed', async () => {
    const v = await check(5);
    assert.equal(v.eligible, false);
    assert.ok(v.reason_codes.includes('INVALID_TENURE'));
    assert.equal((await check(24)).eligible, true);
  });

  test('total EMI exposure may reach 80% of the limit but not exceed it', async () => {
    db.emis = [{ transaction_id: 'old', monthly_installment: 7_000, remaining_installments: 10 }]; // 70k + 10k = 80%
    assert.equal((await check(6)).eligible, true);

    db.emis = [{ transaction_id: 'old', monthly_installment: 7_500, remaining_installments: 10 }]; // 75k + 10k = 85%
    const v = await check(6);
    assert.equal(v.eligible, false);
    assert.ok(v.reason_codes.includes('EMI_EXPOSURE_EXCEEDS_80PCT_OF_LIMIT'));
  });

  test('CIBIL must be on file and at least 650', async () => {
    db.customer = { ...db.customer, cibil_score: 650 };
    assert.equal((await check(6)).eligible, true);

    db.customer = { ...db.customer, cibil_score: 649 };
    assert.ok((await check(6)).reason_codes.includes('CIBIL_BELOW_650_ACCOUNT_STANDING'));

    db.customer = { ...db.customer, cibil_score: null };
    const v = await check(6);
    assert.equal(v.eligible, false);
    assert.match(v.missing_evidence[0], /^cibil_score/);
  });

  test('an overdue account cannot convert', async () => {
    db.customer = { ...db.customer, minimum_due: 500, due_date: ago(2 * DAY) };
    const v = await check(6);
    assert.equal(v.eligible, false);
    assert.ok(v.reason_codes.includes('OVERDUE_AMOUNT_EXISTS'));
  });

  test('a blocked card is not in good standing', async () => {
    db.customer = { ...db.customer, card_status: 'blocked' };
    const v = await check(6);
    assert.equal(v.eligible, false);
    assert.ok(v.reason_codes.includes('ACCOUNT_NOT_IN_GOOD_STANDING'));
  });

  test('a purchase already on EMI cannot be converted again', async () => {
    db.emis = [{ transaction_id: 't1', monthly_installment: 1_000, remaining_installments: 5 }];
    const v = await check(6);
    assert.equal(v.eligible, false);
    assert.ok(v.reason_codes.includes('ALREADY_CONVERTED_TO_EMI'));
  });
});
