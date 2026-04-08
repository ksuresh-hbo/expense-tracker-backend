require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const {
  Configuration,
  PlaidApi,
  PlaidEnvironments,
  Products,
  CountryCode,
} = require('plaid');

const app = express();
app.use(express.json());
app.use(cors());

// ─── Plaid Client ────────────────────────────────────────────────────────────
const plaidConfig = new Configuration({
  basePath: PlaidEnvironments[process.env.PLAID_ENV || 'sandbox'],
  baseOptions: {
    headers: {
      'PLAID-CLIENT-ID': process.env.PLAID_CLIENT_ID,
      'PLAID-SECRET': process.env.PLAID_SECRET,
    },
  },
});
const plaid = new PlaidApi(plaidConfig);

// ─── Token Storage (file-based for personal use) ──────────────────────────────
const TOKENS_FILE = './tokens.json';

function loadTokens() {
  if (fs.existsSync(TOKENS_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8'));
    } catch {
      return {};
    }
  }
  return {};
}

function saveTokens(tokens) {
  fs.writeFileSync(TOKENS_FILE, JSON.stringify(tokens, null, 2));
}

let accessTokens = loadTokens();

// ─── Routes ───────────────────────────────────────────────────────────────────

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', env: process.env.PLAID_ENV || 'sandbox' });
});

// Create link token — called first to open Plaid Link in the mobile app
app.post('/api/create_link_token', async (req, res) => {
  try {
    const response = await plaid.linkTokenCreate({
      user: { client_user_id: 'keerthi-personal' },
      client_name: 'My Expense Tracker',
      products: [Products.Transactions],
      country_codes: [CountryCode.Us],
      language: 'en',
    });
    res.json({ link_token: response.data.link_token });
  } catch (err) {
    console.error('create_link_token error:', err.response?.data || err.message);
    res.status(500).json({ error: err.response?.data?.error_message || err.message });
  }
});

// Exchange public token for access token (called after Plaid Link success)
app.post('/api/exchange_token', async (req, res) => {
  try {
    const { public_token, account_name } = req.body;
    const response = await plaid.itemPublicTokenExchange({ public_token });
    const { access_token, item_id } = response.data;

    accessTokens = loadTokens();
    accessTokens[item_id] = {
      accessToken: access_token,
      accountName: account_name || 'Credit Card',
      addedAt: new Date().toISOString(),
    };
    saveTokens(accessTokens);

    res.json({ success: true, item_id });
  } catch (err) {
    console.error('exchange_token error:', err.response?.data || err.message);
    res.status(500).json({ error: err.response?.data?.error_message || err.message });
  }
});

// Get all transactions across all connected cards
app.get('/api/transactions', async (req, res) => {
  try {
    const startDate =
      req.query.start_date ||
      new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const endDate = req.query.end_date || new Date().toISOString().split('T')[0];

    accessTokens = loadTokens();
    let allTransactions = [];

    for (const [itemId, { accessToken, accountName }] of Object.entries(accessTokens)) {
      let hasMore = true;
      let offset = 0;
      const count = 500;

      while (hasMore) {
        const response = await plaid.transactionsGet({
          access_token: accessToken,
          start_date: startDate,
          end_date: endDate,
          options: { count, offset },
        });

        const txns = response.data.transactions.map((t) => ({
          transaction_id: t.transaction_id,
          account_id: t.account_id,
          item_id: itemId,
          source_account: accountName,
          name: t.merchant_name || t.name,
          amount: t.amount,
          date: t.date,
          category: mapCategory(t.personal_finance_category?.primary || ''),
          category_detailed: t.personal_finance_category?.detailed || '',
          logo_url: t.logo_url || null,
          pending: t.pending,
        }));

        allTransactions = allTransactions.concat(txns);
        offset += txns.length;
        hasMore = allTransactions.length < response.data.total_transactions;
      }
    }

    // Sort by date descending
    allTransactions.sort((a, b) => new Date(b.date) - new Date(a.date));

    res.json({ transactions: allTransactions, count: allTransactions.length });
  } catch (err) {
    console.error('transactions error:', err.response?.data || err.message);
    res.status(500).json({ error: err.response?.data?.error_message || err.message });
  }
});

// Get all connected accounts
app.get('/api/accounts', async (req, res) => {
  try {
    accessTokens = loadTokens();
    let allAccounts = [];

    for (const [itemId, { accessToken, accountName, addedAt }] of Object.entries(accessTokens)) {
      const response = await plaid.accountsGet({ access_token: accessToken });
      const accounts = response.data.accounts.map((a) => ({
        account_id: a.account_id,
        item_id: itemId,
        source_name: accountName,
        name: a.name,
        mask: a.mask,
        type: a.type,
        subtype: a.subtype,
        balance_current: a.balances.current,
        balance_available: a.balances.available,
        added_at: addedAt,
      }));
      allAccounts = allAccounts.concat(accounts);
    }

    res.json({ accounts: allAccounts });
  } catch (err) {
    console.error('accounts error:', err.response?.data || err.message);
    res.status(500).json({ error: err.response?.data?.error_message || err.message });
  }
});

// Remove a connected card
app.delete('/api/accounts/:itemId', async (req, res) => {
  try {
    const { itemId } = req.params;
    accessTokens = loadTokens();
    if (accessTokens[itemId]) {
      // Remove the Plaid item
      await plaid.itemRemove({ access_token: accessTokens[itemId].accessToken }).catch(() => {});
      delete accessTokens[itemId];
      saveTokens(accessTokens);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Category Mapping ─────────────────────────────────────────────────────────
function mapCategory(plaidPrimary) {
  const map = {
    FOOD_AND_DRINK: 'Food & Drink',
    GENERAL_MERCHANDISE: 'Shopping',
    TRANSPORTATION: 'Transportation',
    TRAVEL: 'Travel',
    ENTERTAINMENT: 'Entertainment',
    MEDICAL: 'Health',
    PERSONAL_CARE: 'Health',
    HOME_IMPROVEMENT: 'Home',
    RENT_AND_UTILITIES: 'Bills',
    LOAN_PAYMENTS: 'Bills',
    BANK_FEES: 'Bills',
    GOVERNMENT_AND_NON_PROFIT: 'Other',
    GENERAL_SERVICES: 'Services',
    INCOME: 'Income',
    TRANSFER_IN: 'Transfer',
    TRANSFER_OUT: 'Transfer',
  };
  return map[plaidPrimary] || 'Other';
}

// ─── Start ────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`✅ Expense Tracker backend running on port ${PORT}`);
  console.log(`   Plaid environment: ${process.env.PLAID_ENV || 'sandbox'}`);
});
