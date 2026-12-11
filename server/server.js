const express = require('express');
const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '10mb' }));

const pool = new Pool({
    host: process.env.PGHOST || 'localhost',
    port: Number(process.env.PGPORT || 5432),
    database: process.env.PGDATABASE || 'wholesale_shop_db',
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD || 'postgres'
});

const sessions = new Map();

function createToken(user) {
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, {
        userId: user.user_id || null,
        customerId: user.customer_id || null,
        username: user.username,
        displayName: user.display_name,
        role: user.role
    });
    return token;
}

function requireSession(req, res, next) {
    const token = req.headers.authorization?.replace(/^Bearer\s+/i, '') || req.body?.authToken;
    const session = sessions.get(token);
    if (!session) return res.status(401).json({ error: 'Please sign in again.' });
    req.user = session;
    next();
}

function requireAuth(req, res, next) {
    requireSession(req, res, () => {
        if (req.user.role === 'customer') return res.status(403).json({ error: 'Administrator access is required.' });
        next();
    });
}

function requireCustomer(req, res, next) {
    requireSession(req, res, () => {
        if (req.user.role !== 'customer' || !req.user.customerId) {
            return res.status(403).json({ error: 'Customer access is required.' });
        }
        next();
    });
}

function requireSuperAdmin(req, res, next) {
    requireSession(req, res, () => {
        if (req.user.role !== 'superadmin') {
            return res.status(403).json({ error: 'SuperAdmin access is required.' });
        }
        next();
    });
}

function passwordHash(password, salt) {
    return crypto.pbkdf2Sync(password, salt, 120000, 64, 'sha512').toString('hex');
}

function passwordMatches(password, user) {
    const stored = Buffer.from(user.password_hash, 'hex');
    const incoming = Buffer.from(passwordHash(password, user.password_salt), 'hex');
    return stored.length === incoming.length && crypto.timingSafeEqual(stored, incoming);
}

function validateProductPhotos(photos) {
    if (!Array.isArray(photos) || photos.length < 1 || photos.length > 4) {
        return 'Add between 1 and 4 product photos.';
    }
    for (const photo of photos) {
        if (typeof photo !== 'string' || photo.length > 2 * 1024 * 1024) {
            return 'Each product photo must be a valid JPEG smaller than 1.5 MB after processing.';
        }
        const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/.exec(photo);
        if (!match) return 'Product photos must be valid JPEG images.';
        const image = Buffer.from(match[1], 'base64');
        if (image.length < 4 || image.length > 1.5 * 1024 * 1024 ||
            image.toString('base64') !== match[1] ||
            image[0] !== 0xFF || image[1] !== 0xD8 || image[2] !== 0xFF) {
            return 'Each product photo must be a valid JPEG smaller than 1.5 MB after processing.';
        }
    }
    return null;
}

async function addAudit(req, action, entityType, entityId, details, queryable = pool) {
    await queryable.query(`INSERT INTO audit_log(user_id,username,action,entity_type,entity_id,details,ip_address)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [req.user.userId, req.user.username, action, entityType, entityId, details, req.ip || null]);
}

async function applyCustomerCredits(client, customerId, billIds = null) {
    const billFilter = Array.isArray(billIds) ? ' AND bill_id=ANY($2::int[])' : '';
    const billParams = Array.isArray(billIds) ? [customerId, billIds] : [customerId];
    const bills = await client.query(`SELECT bill_id,final_amount,paid_amount
        FROM bills
        WHERE customer_id=$1 AND final_amount>COALESCE(paid_amount,0)${billFilter}
        ORDER BY bill_date ASC,bill_id ASC
        FOR UPDATE`, billParams);
    const payments = await client.query(`SELECT payment_id,unallocated_amount,payment_mode,collected_by
        FROM customer_payments
        WHERE customer_id=$1 AND unallocated_amount>0
        ORDER BY payment_date ASC,payment_id ASC
        FOR UPDATE`, [customerId]);
    let appliedTotal = 0;

    for (const payment of payments.rows) {
        const originalUnallocated = Number(payment.unallocated_amount);
        let unallocated = originalUnallocated;
        for (const bill of bills.rows) {
            if (unallocated <= 0) break;
            const currentPaid = Number(bill.paid_amount) || 0;
            const pending = Math.max(0, Number(bill.final_amount) - currentPaid);
            if (!pending) continue;

            const allocation = Number(Math.min(pending, unallocated).toFixed(2));
            const paidAmount = Number((currentPaid + allocation).toFixed(2));
            const balanceAmount = Number(Math.max(0, Number(bill.final_amount) - paidAmount).toFixed(2));
            const status = balanceAmount === 0 ? 'Paid' : paidAmount > 0 ? 'Partial' : 'Unpaid';
            await client.query(`UPDATE bills SET paid_amount=$1,balance_amount=$2,payment_status=$3,
                payment_mode=$4,paid_by=$5,due_date=CASE WHEN $2=0 THEN NULL ELSE due_date END
                WHERE bill_id=$6`,
            [paidAmount, balanceAmount, status, payment.payment_mode, payment.collected_by, bill.bill_id]);
            await client.query(`INSERT INTO customer_payment_allocations(payment_id,bill_id,amount)
                VALUES($1,$2,$3)`, [payment.payment_id, bill.bill_id, allocation]);
            bill.paid_amount = paidAmount;
            unallocated = Number((unallocated - allocation).toFixed(2));
            appliedTotal += allocation;
        }
        if (unallocated !== originalUnallocated) {
            await client.query('UPDATE customer_payments SET unallocated_amount=$1 WHERE payment_id=$2',
                [unallocated, payment.payment_id]);
        }
    }

    return Number(appliedTotal.toFixed(2));
}

async function deductInventory(client, productId, qty, billId) {
    const quantity = Number(qty);

    if (!Number.isFinite(quantity) || quantity <= 0) {
        throw new Error(`Invalid quantity for product ID ${productId}`);
    }

    // Deduct stock only if sufficient inventory is available
    const result = await client.query(
        `UPDATE products
         SET stock_qty = stock_qty - $1
         WHERE product_id = $2
         AND stock_qty >= $1
         RETURNING stock_qty`,
        [quantity, productId]
    );

    if (result.rowCount === 0) {
        throw new Error(
            `Insufficient stock or product not found. Product ID: ${productId}`
        );
    }

    // Maintain inventory transaction history
    await client.query(
        `INSERT INTO inventory_log
         (product_id, change_type, quantity, remarks)
         VALUES ($1, $2, $3, $4)`,
        [
            productId,
            'Sale',
            -quantity,
            `Stock deducted for Bill #${billId}`
        ]
    );
}


app.post('/api/auth/login', async (req, res, next) => {
    try {
        const username = String(req.body.username || '').trim().toLowerCase();
        const password = String(req.body.password || '');
        const result = await pool.query('SELECT * FROM app_users WHERE LOWER(username)=LOWER($1) AND is_active=TRUE', [username]);
        if (result.rows.length && passwordMatches(password, result.rows[0])) {
            const user = result.rows[0];
            const token = createToken(user);
            return res.json({ token, user: { id: user.user_id, username: user.username, displayName: user.display_name, role: user.role } });
        }
        const customerResult = await pool.query(`SELECT ca.account_id user_id,ca.customer_id,ca.username,ca.password_hash,ca.password_salt,
            c.customer_name display_name,'customer' role
            FROM customer_accounts ca JOIN customers c ON c.customer_id=ca.customer_id
            WHERE LOWER(ca.username)=LOWER($1) AND ca.is_active=TRUE`, [username]);
        if (!customerResult.rows.length || !passwordMatches(password, customerResult.rows[0])) {
            return res.status(401).json({ error: 'Invalid username or password.' });
        }
        const customer = customerResult.rows[0];
        const token = createToken(customer);
        res.json({
            token,
            user: { id: customer.customer_id, username: customer.username, displayName: customer.display_name, role: customer.role }
        });
    } catch (error) { next(error); }
});

app.post('/api/auth/logout', requireSession, (req, res) => {
    const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    sessions.delete(token);
    res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => res.json({ user: req.user }));

async function initDatabase() {
    const table = await pool.query("SELECT to_regclass('public.categories') AS name");
    if (!table.rows[0].name) {
        await pool.query(fs.readFileSync(path.join(__dirname, '..', 'sql', 'postgres_schema.sql'), 'utf8'));
        await pool.query(fs.readFileSync(path.join(__dirname, '..', 'sql', 'postgres_sample_data.sql'), 'utf8'));
    }

    await pool.query(`ALTER TABLE bills ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(12,2) NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE bills ADD COLUMN IF NOT EXISTS balance_amount NUMERIC(12,2) NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE bills ADD COLUMN IF NOT EXISTS due_date DATE`);
    await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS repeat_order_days INTEGER NOT NULL DEFAULT 30`);
    await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS photo_data TEXT`);
    await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS latitude NUMERIC(10,7)`);
    await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS longitude NUMERIC(10,7)`);
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS photos JSONB NOT NULL DEFAULT '[]'::jsonb`);
    await pool.query(`CREATE TABLE IF NOT EXISTS customer_rates (
        customer_id INTEGER NOT NULL REFERENCES customers(customer_id) ON DELETE CASCADE,
        product_id INTEGER NOT NULL REFERENCES products(product_id) ON DELETE CASCADE,
        custom_unit_price NUMERIC(10,2) NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (customer_id, product_id)
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS app_users (
        user_id SERIAL PRIMARY KEY,
        username VARCHAR(100) NOT NULL UNIQUE,
        display_name VARCHAR(150) NOT NULL,
        password_hash TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        role VARCHAR(30) NOT NULL DEFAULT 'staff',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS customer_accounts (
        account_id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL UNIQUE REFERENCES customers(customer_id) ON DELETE CASCADE,
        username VARCHAR(100) NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS customer_payments (
        payment_id BIGSERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(customer_id) ON DELETE RESTRICT,
        payment_date DATE NOT NULL,
        amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        unallocated_amount NUMERIC(12,2) NOT NULL CHECK (unallocated_amount >= 0 AND unallocated_amount <= amount),
        payment_mode payment_mode_type NOT NULL DEFAULT 'Cash',
        notes TEXT,
        collected_by INTEGER REFERENCES app_users(user_id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS customer_payment_allocations (
        allocation_id BIGSERIAL PRIMARY KEY,
        payment_id BIGINT NOT NULL REFERENCES customer_payments(payment_id) ON DELETE RESTRICT,
        bill_id INTEGER NOT NULL REFERENCES bills(bill_id) ON DELETE RESTRICT,
        amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(payment_id,bill_id)
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS customer_payments_customer_date_idx
        ON customer_payments(customer_id,payment_date,payment_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS customer_payment_allocations_bill_idx
        ON customer_payment_allocations(bill_id)`);
    const customers = await pool.query('SELECT customer_id, phone FROM customers');
    for (const customer of customers.rows) {
        const existing = await pool.query('SELECT account_id FROM customer_accounts WHERE customer_id=$1', [customer.customer_id]);
        if (!existing.rows.length) {
            const salt = crypto.randomBytes(16).toString('hex');
            const hash = passwordHash(`${customer.phone}@123`, salt);
            await pool.query(`INSERT INTO customer_accounts(customer_id,username,password_hash,password_salt)
                VALUES($1,$2,$3,$4) ON CONFLICT (customer_id) DO NOTHING`,
            [customer.customer_id, customer.phone, hash, salt]);
        }
    }
    await pool.query(`CREATE TABLE IF NOT EXISTS audit_log (
        audit_id BIGSERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES app_users(user_id),
        username VARCHAR(100),
        action VARCHAR(100) NOT NULL,
        entity_type VARCHAR(50),
        entity_id INTEGER,
        details TEXT,
        ip_address VARCHAR(60),
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS staff_performance_targets (
        target_id BIGSERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
        period_start DATE NOT NULL CHECK (EXTRACT(DAY FROM period_start)=1),
        billed_value NUMERIC(14,2) CHECK (billed_value >= 0),
        bills_created INTEGER CHECK (bills_created >= 0),
        orders_created INTEGER CHECK (orders_created >= 0),
        account_payment_amount NUMERIC(14,2) CHECK (account_payment_amount >= 0),
        bill_payments INTEGER CHECK (bill_payments >= 0),
        expense_budget NUMERIC(14,2) CHECK (expense_budget >= 0),
        tracked_actions INTEGER CHECK (tracked_actions >= 0),
        updated_by INTEGER NOT NULL REFERENCES app_users(user_id),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (user_id,period_start)
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS expenses (
        expense_id SERIAL PRIMARY KEY,
        expense_date DATE NOT NULL,
        description VARCHAR(200) NOT NULL,
        amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        notes TEXT,
        created_by INTEGER REFERENCES app_users(user_id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query(`ALTER TABLE bills ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES app_users(user_id)`);
    await pool.query(`ALTER TABLE bills ADD COLUMN IF NOT EXISTS paid_by INTEGER REFERENCES app_users(user_id)`);

    await pool.query(`CREATE TABLE IF NOT EXISTS orders (
        order_id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(customer_id) ON DELETE RESTRICT,
        order_date DATE NOT NULL,
        delivery_status VARCHAR(20) NOT NULL DEFAULT 'Pending',
        delivery_date DATE,
        notes TEXT,
        bill_id INTEGER REFERENCES bills(bill_id) ON DELETE SET NULL,
        created_by INTEGER REFERENCES app_users(user_id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS order_items (
        order_item_id SERIAL PRIMARY KEY,
        order_id INTEGER NOT NULL REFERENCES orders(order_id) ON DELETE CASCADE,
        product_id INTEGER NOT NULL REFERENCES products(product_id) ON DELETE RESTRICT,
        quantity INTEGER NOT NULL,
        unit_price NUMERIC(10,2) NOT NULL,
        subtotal NUMERIC(12,2) NOT NULL
    )`);

    const admin = await pool.query('SELECT user_id FROM app_users WHERE username=$1', ['admin']);
    if (!admin.rows.length) {
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = crypto.pbkdf2Sync('admin123', salt, 120000, 64, 'sha512').toString('hex');
        await pool.query(`INSERT INTO app_users(username,display_name,password_hash,password_salt,role)
            VALUES('admin','Administrator',$1,$2,'admin')`, [hash, salt]);
    }

    const superAdminUsername = String(process.env.SUPERADMIN_USERNAME || '').trim();
    const superAdminPassword = String(process.env.SUPERADMIN_PASSWORD || '');
    if (superAdminUsername || superAdminPassword) {
        if (!superAdminUsername || superAdminUsername.length > 100 ||
            superAdminPassword.length < 12 || superAdminPassword.length > 200) {
            throw new Error('Set SUPERADMIN_USERNAME and a SUPERADMIN_PASSWORD of 12 to 200 characters.');
        }
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = passwordHash(superAdminPassword, salt);
        const existingSuperAdmin = await pool.query(
            'SELECT user_id FROM app_users WHERE LOWER(username)=LOWER($1)',
            [superAdminUsername]
        );
        if (existingSuperAdmin.rows.length) {
            await pool.query(`UPDATE app_users SET display_name=$1,password_hash=$2,password_salt=$3,
                role='superadmin',is_active=TRUE WHERE user_id=$4`,
            [String(process.env.SUPERADMIN_DISPLAY_NAME || 'Super Administrator').slice(0, 150),
                hash, salt, existingSuperAdmin.rows[0].user_id]);
        } else {
            await pool.query(`INSERT INTO app_users(username,display_name,password_hash,password_salt,role)
                VALUES($1,$2,$3,$4,'superadmin')`,
            [superAdminUsername, String(process.env.SUPERADMIN_DISPLAY_NAME || 'Super Administrator').slice(0, 150),
                hash, salt]);
        }
    }
}

app.get('/api/superadmin/performance', requireSuperAdmin, async (req, res, next) => {
    try {
        const from = String(req.query.from || '').trim();
        const to = String(req.query.to || '').trim();
        const validDate = value => {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
            const parsed = new Date(`${value}T00:00:00.000Z`);
            return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
        };
        const monthEnd = validDate(from)
            ? new Date(Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)), 0)).toISOString().slice(0, 10)
            : '';
        if (!validDate(from) || !validDate(to) || !from.endsWith('-01') || to !== monthEnd) {
            return res.status(400).json({ error: 'Choose a complete calendar month.' });
        }

        const result = await pool.query(`WITH bills_by_user AS (
                SELECT created_by user_id,COUNT(*)::int bills_created,COALESCE(SUM(final_amount),0) invoice_value
                FROM bills WHERE created_by IS NOT NULL AND bill_date BETWEEN $1::date AND $2::date
                GROUP BY created_by
            ), orders_by_user AS (
                SELECT created_by user_id,COUNT(*)::int orders_created
                FROM orders WHERE created_by IS NOT NULL AND order_date BETWEEN $1::date AND $2::date
                GROUP BY created_by
            ), account_payments_by_user AS (
                SELECT collected_by user_id,COUNT(*)::int account_payments,
                    COALESCE(SUM(amount),0) account_payment_amount
                FROM customer_payments
                WHERE collected_by IS NOT NULL AND payment_date BETWEEN $1::date AND $2::date
                GROUP BY collected_by
            ), expenses_by_user AS (
                SELECT created_by user_id,COUNT(*)::int expenses_recorded,COALESCE(SUM(amount),0) expense_amount
                FROM expenses WHERE created_by IS NOT NULL AND expense_date BETWEEN $1::date AND $2::date
                GROUP BY created_by
            ), bill_payments_by_user AS (
                SELECT user_id,COUNT(*)::int bill_payments
                FROM audit_log
                WHERE action='COLLECT_PAYMENT' AND user_id IS NOT NULL
                    AND created_at >= $1::date AND created_at < $2::date + INTERVAL '1 day'
                GROUP BY user_id
            ), actions_by_user AS (
                SELECT user_id,COUNT(*)::int actions
                FROM audit_log
                WHERE user_id IS NOT NULL AND created_at >= $1::date
                    AND created_at < $2::date + INTERVAL '1 day'
                GROUP BY user_id
            )
            SELECT u.user_id id,u.username,u.display_name "displayName",u.role,u.is_active "isActive",
                COALESCE(b.bills_created,0)::int "billsCreated",COALESCE(b.invoice_value,0) "invoiceValue",
                COALESCE(o.orders_created,0)::int "ordersCreated",
                COALESCE(p.account_payments,0)::int "accountPayments",
                COALESCE(p.account_payment_amount,0) "accountPaymentAmount",
                COALESCE(e.expenses_recorded,0)::int "expensesRecorded",
                COALESCE(e.expense_amount,0) "expenseAmount",
                COALESCE(bp.bill_payments,0)::int "billPayments",
                COALESCE(a.actions,0)::int "trackedActions",
                t.billed_value "targetBilledValue",t.bills_created "targetBillsCreated",
                t.orders_created "targetOrdersCreated",t.account_payment_amount "targetAccountPaymentAmount",
                t.bill_payments "targetBillPayments",t.expense_budget "targetExpenseBudget",
                t.tracked_actions "targetTrackedActions",t.updated_at::text "targetUpdatedAt"
            FROM app_users u
            LEFT JOIN bills_by_user b ON b.user_id=u.user_id
            LEFT JOIN orders_by_user o ON o.user_id=u.user_id
            LEFT JOIN account_payments_by_user p ON p.user_id=u.user_id
            LEFT JOIN expenses_by_user e ON e.user_id=u.user_id
            LEFT JOIN bill_payments_by_user bp ON bp.user_id=u.user_id
            LEFT JOIN actions_by_user a ON a.user_id=u.user_id
            LEFT JOIN staff_performance_targets t ON t.user_id=u.user_id AND t.period_start=$1::date
            WHERE u.role NOT IN ('superadmin','customer')
            ORDER BY COALESCE(a.actions,0) DESC,COALESCE(b.invoice_value,0) DESC,u.display_name`,
        [from, to]);
        res.json({ from, to, users: result.rows });
    } catch (error) { next(error); }
});

app.put('/api/superadmin/performance/targets/:userId', requireSuperAdmin, async (req, res, next) => {
    const client = await pool.connect();
    let transactionStarted = false;
    try {
        const body = req.body || {};
        const userId = Number(req.params.userId);
        const periodStart = String(body.periodStart || '').trim();
        const targets = body.targets;
        if (!targets || typeof targets !== 'object' || Array.isArray(targets)) {
            return res.status(400).json({ error: 'Provide target values as an object.' });
        }
        const dateValue = new Date(`${periodStart}T00:00:00.000Z`);
        const validPeriod = /^\d{4}-\d{2}-01$/.test(periodStart) &&
            !Number.isNaN(dateValue.getTime()) &&
            dateValue.toISOString().slice(0, 10) === periodStart;
        const targetDefinitions = [
            ['billedValue', 'amount'],
            ['billsCreated', 'count'],
            ['ordersCreated', 'count'],
            ['accountPaymentAmount', 'amount'],
            ['billPayments', 'count'],
            ['expenseBudget', 'amount'],
            ['trackedActions', 'count']
        ];
        const normalizedTargets = {};
        for (const [key, type] of targetDefinitions) {
            const value = targets[key];
            if (value === undefined || value === null) {
                normalizedTargets[key] = null;
                continue;
            }
            if (typeof value !== 'number' && typeof value !== 'string') {
                return res.status(400).json({ error: 'Target values must be numeric.' });
            }
            if (typeof value === 'string' && value.trim() === '') {
                normalizedTargets[key] = null;
                continue;
            }
            const number = Number(value);
            const validAmount = type === 'amount' && Number.isFinite(number) && number >= 0 &&
                number <= 999999999999.99 &&
                Math.abs(number * 100 - Math.round(number * 100)) < 0.00001;
            const validCount = type === 'count' && Number.isSafeInteger(number) &&
                number >= 0 && number <= 2147483647;
            if (!validAmount && !validCount) {
                return res.status(400).json({
                    error: 'Targets must be non-negative; counts must be whole numbers and amounts may have at most two decimals.'
                });
            }
            normalizedTargets[key] = number;
        }
        if (!Number.isSafeInteger(userId) || userId < 1 || !validPeriod) {
            return res.status(400).json({ error: 'Choose a staff account and a valid target month.' });
        }

        const user = await client.query(
            `SELECT user_id FROM app_users WHERE user_id=$1 AND role NOT IN ('superadmin','customer')`,
            [userId]
        );
        if (!user.rows.length) return res.status(404).json({ error: 'Staff account not found.' });

        await client.query('BEGIN');
        transactionStarted = true;
        const values = [
            userId, periodStart, normalizedTargets.billedValue, normalizedTargets.billsCreated,
            normalizedTargets.ordersCreated, normalizedTargets.accountPaymentAmount,
            normalizedTargets.billPayments, normalizedTargets.expenseBudget,
            normalizedTargets.trackedActions, req.user.userId
        ];
        const saved = await client.query(`INSERT INTO staff_performance_targets
            (user_id,period_start,billed_value,bills_created,orders_created,account_payment_amount,
                bill_payments,expense_budget,tracked_actions,updated_by)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
            ON CONFLICT (user_id,period_start) DO UPDATE SET
                billed_value=EXCLUDED.billed_value,bills_created=EXCLUDED.bills_created,
                orders_created=EXCLUDED.orders_created,account_payment_amount=EXCLUDED.account_payment_amount,
                bill_payments=EXCLUDED.bill_payments,expense_budget=EXCLUDED.expense_budget,
                tracked_actions=EXCLUDED.tracked_actions,updated_by=EXCLUDED.updated_by,
                updated_at=CURRENT_TIMESTAMP
            RETURNING target_id`, values);
        await addAudit(req, 'SET_PERFORMANCE_TARGET', 'performance_target', Number(saved.rows[0].target_id),
            `Staff=${userId}; period=${periodStart}; targets=${JSON.stringify(normalizedTargets)}`, client);
        await client.query('COMMIT');
        transactionStarted = false;
        res.json({ ok: true });
    } catch (error) {
        if (transactionStarted) await client.query('ROLLBACK');
        next(error);
    } finally { client.release(); }
});

app.get('/api/db', requireAuth, async (_req, res, next) => {
    try {
        const [categories, products, customers, bills, inventory, customerRates, orders, orderItems, billItems, expenses, customerPayments] = await Promise.all([
            pool.query('SELECT category_id id, category_name name FROM categories ORDER BY category_id'),
            pool.query('SELECT product_id id, product_name name, category_id "categoryId", unit_price "unitPrice", cost_price "costPrice", unit_type unit, stock_qty stock, reorder_level reorder, photos FROM products ORDER BY product_id'),
            pool.query('SELECT customer_id id, customer_name name, phone, email, address, gst_number gst, credit_limit credit, repeat_order_days "repeatOrderDays", photo_data "photoData", latitude, longitude FROM customers ORDER BY customer_id'),
            pool.query(`SELECT b.bill_id id,b.customer_id "customerId",b.bill_date::text date,b.due_date::text "dueDate",b.total_amount total,b.discount_pct discount,b.tax_pct tax,b.final_amount final,b.paid_amount "paidAmount",b.balance_amount "balanceAmount",b.payment_status status,b.payment_mode mode,b.created_by "createdBy",b.paid_by "paidBy",c1.username "createdByName",c2.username "paidByName" FROM bills b LEFT JOIN app_users c1 ON c1.user_id=b.created_by LEFT JOIN app_users c2 ON c2.user_id=b.paid_by ORDER BY b.bill_id`),
            pool.query('SELECT il.log_id id, il.product_id "productId", il.change_type type, il.quantity qty, il.remarks, il.log_date::text date FROM inventory_log il ORDER BY il.log_id'),
            pool.query('SELECT customer_id "customerId", product_id "productId", custom_unit_price "customUnitPrice" FROM customer_rates'),
            pool.query(`SELECT o.order_id id,o.customer_id "customerId",o.order_date::text "orderDate",o.delivery_status "deliveryStatus",o.delivery_date::text "deliveryDate",o.notes,o.bill_id "billId",o.created_by "createdBy",u.username "createdByName",o.created_at::text "createdAt" FROM orders o LEFT JOIN app_users u ON u.user_id=o.created_by ORDER BY o.order_date DESC,o.order_id DESC`),
            pool.query('SELECT order_item_id id,order_id "orderId",product_id "productId",quantity,unit_price "unitPrice",subtotal FROM order_items ORDER BY order_item_id'),
            pool.query('SELECT bi.item_id id, bi.bill_id "billId", bi.product_id "productId", bi.quantity, bi.unit_price "unitPrice", bi.subtotal FROM bill_items bi ORDER BY bi.item_id'),
            pool.query(`SELECT e.expense_id id,e.expense_date::text date,e.description,e.amount,e.notes,u.username "createdByName" FROM expenses e LEFT JOIN app_users u ON u.user_id=e.created_by ORDER BY e.expense_date DESC,e.expense_id DESC`),
            pool.query(`SELECT cp.payment_id id,cp.customer_id "customerId",cp.payment_date::text date,
                cp.amount,cp.amount-cp.unallocated_amount "allocatedAmount",
                cp.unallocated_amount "advanceAmount",cp.payment_mode mode,cp.notes,
                u.display_name "collectedByName"
                FROM customer_payments cp LEFT JOIN app_users u ON u.user_id=cp.collected_by
                ORDER BY cp.payment_date DESC,cp.payment_id DESC`)
        ]);
        res.json({ categories: categories.rows, products: products.rows, customers: customers.rows, bills: bills.rows, inventory: inventory.rows, customerRates: customerRates.rows, orders: orders.rows, orderItems: orderItems.rows, billItems: billItems.rows, expenses: expenses.rows, customerPayments: customerPayments.rows, nextId: { products: 100000, customers: 100000, bills: 100000 } });
    } catch (error) { next(error); }
});

app.get('/api/customer/portal', requireCustomer, async (req, res, next) => {
    try {
        const customerId = req.user.customerId;
        const [profile, products, orders, orderItems, bills, advancePayments] = await Promise.all([
            pool.query(`SELECT customer_name name,phone,email,address,gst_number gst,photo_data "photoData",latitude,longitude
                FROM customers WHERE customer_id=$1`, [customerId]),
            pool.query(`SELECT p.product_id id,p.product_name name,p.unit_type unit,p.stock_qty stock,p.photos,
                COALESCE(cr.custom_unit_price,p.unit_price) "unitPrice"
                FROM products p LEFT JOIN customer_rates cr ON cr.product_id=p.product_id AND cr.customer_id=$1
                ORDER BY p.product_name`, [customerId]),
            pool.query(`SELECT order_id id,order_date::text "orderDate",delivery_status "deliveryStatus",
                delivery_date::text "deliveryDate",notes,bill_id "billId"
                FROM orders WHERE customer_id=$1 ORDER BY order_date DESC,order_id DESC`, [customerId]),
            pool.query(`SELECT oi.order_id "orderId",oi.product_id "productId",p.product_name name,
                oi.quantity,oi.unit_price "unitPrice",oi.subtotal
                FROM order_items oi JOIN orders o ON o.order_id=oi.order_id
                JOIN products p ON p.product_id=oi.product_id
                WHERE o.customer_id=$1 ORDER BY oi.order_item_id`, [customerId]),
            pool.query(`SELECT bill_id id,bill_date::text date,due_date::text "dueDate",total_amount total,
                discount_pct discount,final_amount final,paid_amount "paidAmount",balance_amount "balanceAmount",
                payment_status status,payment_mode mode
                FROM bills WHERE customer_id=$1 ORDER BY bill_date DESC,bill_id DESC`, [customerId]),
            pool.query(`SELECT payment_id id,payment_date::text date,amount,unallocated_amount "advanceAmount",
                amount-unallocated_amount "allocatedAmount",payment_mode mode,notes
                FROM customer_payments WHERE customer_id=$1 ORDER BY payment_date DESC,payment_id DESC`, [customerId])
        ]);
        if (!profile.rows.length) return res.status(404).json({ error: 'Customer profile not found.' });
        const itemsByOrder = new Map();
        for (const item of orderItems.rows) {
            if (!itemsByOrder.has(item.orderId)) itemsByOrder.set(item.orderId, []);
            itemsByOrder.get(item.orderId).push(item);
        }
        res.json({
            profile: profile.rows[0],
            products: products.rows,
            orders: orders.rows.map(order => ({ ...order, items: itemsByOrder.get(order.id) || [] })),
            bills: bills.rows,
            advancePayments: advancePayments.rows,
            advanceCredit: advancePayments.rows.reduce((total, payment) => total + Number(payment.advanceAmount), 0)
        });
    } catch (error) { next(error); }
});

app.put('/api/customer/profile', requireCustomer, async (req, res, next) => {
    try {
        const name = String(req.body.name || '').trim();
        const email = String(req.body.email || '').trim();
        const address = String(req.body.address || '').trim();
        const gst = String(req.body.gst || '').trim().toUpperCase();
        const hasPhoto = Object.prototype.hasOwnProperty.call(req.body, 'photoData');
        const photoData = req.body.photoData;
        const hasLatitude = Object.prototype.hasOwnProperty.call(req.body, 'latitude');
        const hasLongitude = Object.prototype.hasOwnProperty.call(req.body, 'longitude');
        const hasLocation = hasLatitude || hasLongitude;
        if (!name || name.length > 150 || email.length > 150 || gst.length > 20) {
            return res.status(400).json({ error: 'Enter a valid name, email, and GST number.' });
        }
        if (hasPhoto && photoData !== null && (typeof photoData !== 'string' ||
            photoData.length > 1500000 ||
            !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(photoData))) {
            return res.status(400).json({ error: 'Choose a valid image smaller than 1.5 MB after processing.' });
        }
        let latitude = null;
        let longitude = null;
        if (hasLocation) {
            if (!hasLatitude || !hasLongitude) {
                return res.status(400).json({ error: 'Provide both latitude and longitude.' });
            }
            const latitudeValue = req.body.latitude;
            const longitudeValue = req.body.longitude;
            const isClearingLocation = (latitudeValue === null || latitudeValue === '') &&
                (longitudeValue === null || longitudeValue === '');
            if (!isClearingLocation) {
                latitude = Number(latitudeValue);
                longitude = Number(longitudeValue);
                if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
                    !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
                    return res.status(400).json({ error: 'Enter valid latitude and longitude coordinates.' });
                }
            }
        }
        await pool.query(`UPDATE customers SET customer_name=$1,email=$2,address=$3,gst_number=$4,
            photo_data=CASE WHEN $5 THEN $6 ELSE photo_data END,
            latitude=CASE WHEN $7 THEN $8 ELSE latitude END,
            longitude=CASE WHEN $7 THEN $9 ELSE longitude END
            WHERE customer_id=$10`,
        [name, email || null, address || null, gst || null, hasPhoto, photoData ?? null,
            hasLocation, latitude, longitude, req.user.customerId]);
        res.json({ ok: true });
    } catch (error) { next(error); }
});

app.put('/api/customer/password', requireCustomer, async (req, res, next) => {
    try {
        const currentPassword = String(req.body.currentPassword || '');
        const newPassword = String(req.body.newPassword || '');
        if (newPassword.length < 8 || newPassword.length > 200) {
            return res.status(400).json({ error: 'New password must be at least 8 characters.' });
        }
        const result = await pool.query('SELECT password_hash,password_salt FROM customer_accounts WHERE customer_id=$1', [req.user.customerId]);
        if (!result.rows.length || !passwordMatches(currentPassword, result.rows[0])) {
            return res.status(400).json({ error: 'Current password is incorrect.' });
        }
        const salt = crypto.randomBytes(16).toString('hex');
        await pool.query('UPDATE customer_accounts SET password_hash=$1,password_salt=$2 WHERE customer_id=$3',
            [passwordHash(newPassword, salt), salt, req.user.customerId]);
        res.json({ ok: true });
    } catch (error) { next(error); }
});

app.post('/api/customer/orders', requireCustomer, async (req, res, next) => {
    const client = await pool.connect();
    try {
        const items = Array.isArray(req.body.items) ? req.body.items : [];
        const deliveryDate = String(req.body.deliveryDate || '').trim();
        const parsedDeliveryDate = new Date(`${deliveryDate}T00:00:00.000Z`);
        const validDeliveryDate = /^\d{4}-\d{2}-\d{2}$/.test(deliveryDate) &&
            !Number.isNaN(parsedDeliveryDate.getTime()) &&
            parsedDeliveryDate.toISOString().slice(0, 10) === deliveryDate &&
            deliveryDate >= new Date().toISOString().slice(0, 10);
        if (!items.length || items.length > 100) {
            return res.status(400).json({ error: 'Add at least one item to your order.' });
        }
        if (!validDeliveryDate) {
            return res.status(400).json({ error: 'Choose a valid expected delivery date that is not in the past.' });
        }
        await client.query('BEGIN');
        const order = await client.query(`INSERT INTO orders(customer_id,order_date,delivery_status,delivery_date,notes,created_by)
            VALUES($1,CURRENT_DATE,'Pending',$2,$3,NULL) RETURNING order_id`,
        [req.user.customerId, deliveryDate, String(req.body.notes || '').trim().slice(0, 1000) || null]);
        const orderId = order.rows[0].order_id;
        for (const item of items) {
            const productId = Number(item.productId);
            const quantity = Number(item.quantity);
            if (!Number.isInteger(productId) || !Number.isInteger(quantity) || quantity <= 0 || quantity > 100000) {
                throw new Error('Each order item must have a valid product and quantity.');
            }
            const product = await client.query(`SELECT p.unit_price,cr.custom_unit_price
                FROM products p LEFT JOIN customer_rates cr ON cr.product_id=p.product_id AND cr.customer_id=$1
                WHERE p.product_id=$2`, [req.user.customerId, productId]);
            if (!product.rows.length) throw new Error('A selected product is no longer available.');
            const unitPrice = Number(product.rows[0].custom_unit_price ?? product.rows[0].unit_price);
            await client.query(`INSERT INTO order_items(order_id,product_id,quantity,unit_price,subtotal)
                VALUES($1,$2,$3,$4,$5)`, [orderId, productId, quantity, unitPrice, unitPrice * quantity]);
        }
        await client.query('COMMIT');
        res.json({ id: orderId });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.message.startsWith('Each order item') || error.message.startsWith('A selected product')) {
            return res.status(400).json({ error: error.message });
        }
        next(error);
    } finally { client.release(); }
});

app.post('/api/customer-payments', requireAuth, async (req, res, next) => {
    const client = await pool.connect();
    let transactionStarted = false;
    try {
        const customerId = Number(req.body.customerId);
        const paymentDate = String(req.body.date || '').trim();
        const dateValue = new Date(`${paymentDate}T00:00:00.000Z`);
        const validDate = /^\d{4}-\d{2}-\d{2}$/.test(paymentDate) &&
            !Number.isNaN(dateValue.getTime()) &&
            dateValue.toISOString().slice(0, 10) === paymentDate &&
            paymentDate <= new Date().toISOString().slice(0, 10);
        const amountInput = req.body.amount;
        const amount = Number(amountInput);
        const mode = String(req.body.mode || 'Cash');
        const notes = String(req.body.notes || '').trim();
        if (!Number.isInteger(customerId) || !validDate ||
            amountInput === undefined || amountInput === null || String(amountInput).trim() === '' ||
            !Number.isFinite(amount) || amount <= 0 || amount > 9999999999.99 ||
            Math.abs(amount * 100 - Math.round(amount * 100)) > 0.00001 ||
            !['Cash', 'Online', 'Credit'].includes(mode) || notes.length > 500) {
            return res.status(400).json({ error: 'Enter a customer, valid payment date, amount, and payment mode.' });
        }
        const customer = await client.query('SELECT customer_id FROM customers WHERE customer_id=$1', [customerId]);
        if (!customer.rows.length) return res.status(404).json({ error: 'Customer not found.' });

        await client.query('BEGIN');
        transactionStarted = true;
        const payment = await client.query(`INSERT INTO customer_payments
            (customer_id,payment_date,amount,unallocated_amount,payment_mode,notes,collected_by)
            VALUES($1,$2,$3,$3,$4,$5,$6) RETURNING payment_id`,
        [customerId, paymentDate, amount.toFixed(2), mode, notes || null, req.user.userId]);
        const paymentId = payment.rows[0].payment_id;
        const totalAppliedAmount = await applyCustomerCredits(client, customerId);
        const advanceResult = await client.query(
            `SELECT unallocated_amount,
                (SELECT COALESCE(SUM(unallocated_amount),0)
                    FROM customer_payments WHERE customer_id=$2) available_credit
             FROM customer_payments WHERE payment_id=$1`,
            [paymentId, customerId]
        );
        const advanceAmount = Number(advanceResult.rows[0].unallocated_amount);
        const availableCredit = Number(advanceResult.rows[0].available_credit);
        const appliedAmount = Number((amount - advanceAmount).toFixed(2));
        await addAudit(req, 'RECORD_CUSTOMER_PAYMENT', 'customer_payment', Number(paymentId),
            `Customer=${customerId}; amount=${amount.toFixed(2)}; applied=${appliedAmount.toFixed(2)}; totalApplied=${totalAppliedAmount.toFixed(2)}; advance=${advanceAmount.toFixed(2)}; mode=${mode}; date=${paymentDate}`,
            client);
        await client.query('COMMIT');
        transactionStarted = false;
        res.json({ id: paymentId, appliedAmount, advanceAmount, availableCredit });
    } catch (error) {
        if (transactionStarted) await client.query('ROLLBACK');
        next(error);
    } finally { client.release(); }
});

app.post('/api/expenses', requireAuth, async (req, res, next) => {
    try {
        const description = String(req.body.description || '').trim();
        const date = String(req.body.date || '').trim();
        const amount = Number(req.body.amount);
        const notes = String(req.body.notes || '').trim();
        const parsedDate = new Date(`${date}T00:00:00.000Z`);
        const validDate = /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === date;
        if (!description || description.length > 200 || !validDate || !Number.isFinite(amount) || amount <= 0) {
            return res.status(400).json({ error: 'Enter a description, valid date, and amount greater than zero.' });
        }
        const result = await pool.query(`INSERT INTO expenses(expense_date,description,amount,notes,created_by)
            VALUES($1,$2,$3,$4,$5) RETURNING expense_id`, [date, description, amount, notes || null, req.user.userId]);
        const id = result.rows[0].expense_id;
        await addAudit(req, 'RECORD_EXPENSE', 'expense', id, `${description}; amount=${amount}; date=${date}`);
        res.json({ id });
    } catch (error) { next(error); }
});

app.delete('/api/expenses/:id', requireAuth, async (req, res, next) => {
    try {
        const result = await pool.query('DELETE FROM expenses WHERE expense_id=$1 RETURNING description,amount', [req.params.id]);
        if (!result.rows.length) return res.status(404).json({ error: 'Expense not found.' });
        const expense = result.rows[0];
        await addAudit(req, 'DELETE_EXPENSE', 'expense', Number(req.params.id), `${expense.description}; amount=${expense.amount}`);
        res.json({ ok: true });
    } catch (error) { next(error); }
});

app.post('/api/products', requireAuth, async (req, res, next) => {
    try {
        const p = req.body || {};
        const photosError = validateProductPhotos(p.photos);
        if (photosError) return res.status(400).json({ error: photosError });
        let result;
        if (p.id) result = await pool.query(`UPDATE products SET product_name=$1,category_id=$2,unit_price=$3,cost_price=$4,unit_type=$5,stock_qty=$6,reorder_level=$7,photos=$8::jsonb WHERE product_id=$9 RETURNING product_id`, [p.name, p.categoryId, p.unitPrice, p.costPrice, p.unit, p.stock, p.reorder, JSON.stringify(p.photos), p.id]);
        else result = await pool.query(`INSERT INTO products(product_name,category_id,unit_price,cost_price,unit_type,stock_qty,reorder_level,photos) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb) RETURNING product_id`, [p.name, p.categoryId, p.unitPrice, p.costPrice, p.unit, p.stock, p.reorder, JSON.stringify(p.photos)]);
        if (!result.rows.length) return res.status(404).json({ error: 'Product not found.' });
        res.json({ id: result.rows[0].product_id });
    } catch (error) { next(error); }
});

app.delete('/api/products/:id', requireAuth, async (req, res, next) => {
    try { await pool.query('DELETE FROM products WHERE product_id=$1', [req.params.id]); res.json({ ok: true }); }
    catch (error) { next(error); }
});

app.post('/api/customers', requireAuth, async (req, res, next) => {
    try {
        const c = req.body;
        let result;
        if (c.id) {
            result = await pool.query(`UPDATE customers SET customer_name=$1,phone=$2,email=$3,address=$4,gst_number=$5,credit_limit=$6,repeat_order_days=$7,photo_data=$8,latitude=$9,longitude=$10 WHERE customer_id=$11 RETURNING customer_id`,
                [c.name, c.phone, c.email, c.address, c.gst, c.credit, c.repeatOrderDays || 30, c.photoData || null, c.latitude ?? null, c.longitude ?? null, c.id]);
            if (result.rows.length) await pool.query('UPDATE customer_accounts SET username=$1 WHERE customer_id=$2', [c.phone, c.id]);
        } else {
            result = await pool.query(`INSERT INTO customers(customer_name,phone,email,address,gst_number,credit_limit,repeat_order_days,photo_data,latitude,longitude) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING customer_id`,
                [c.name, c.phone, c.email, c.address, c.gst, c.credit, c.repeatOrderDays || 30, c.photoData || null, c.latitude ?? null, c.longitude ?? null]);
            const salt = crypto.randomBytes(16).toString('hex');
            await pool.query(`INSERT INTO customer_accounts(customer_id,username,password_hash,password_salt)
                VALUES($1,$2,$3,$4)`, [result.rows[0].customer_id, c.phone, passwordHash(`${c.phone}@123`, salt), salt]);
        }
        res.json({ id: result.rows[0].customer_id });
    } catch (error) { next(error); }
});

app.delete('/api/customers/:id', requireAuth, async (req, res, next) => {
    try { await pool.query('DELETE FROM customers WHERE customer_id=$1', [req.params.id]); res.json({ ok: true }); }
    catch (error) { next(error); }
});

app.post('/api/bills', requireAuth, async (req, res, next) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const b = req.body;
        const paidAmount = 0;
        const balanceAmount = Number(b.final);
        const bill = await client.query(`INSERT INTO bills(customer_id,bill_date,due_date,total_amount,discount_pct,tax_pct,final_amount,paid_amount,balance_amount,payment_status,payment_mode,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING bill_id`, [b.customerId, b.date, b.dueDate || null, b.total, b.discount, 0, b.final, paidAmount, balanceAmount, 'Unpaid', b.mode, req.user.userId]);
        const billId = bill.rows[0].bill_id;
        for (const item of b.items || []) {
            await client.query('INSERT INTO bill_items(bill_id,product_id,quantity,unit_price,subtotal) VALUES($1,$2,$3,$4,$5)', [billId, item.productId, item.qty, item.unitPrice, item.subtotal]);
            // 2. Deduct inventory
            await deductInventory(
                client,
                item.productId,
                item.qty,
                billId
            );
            await client.query(`INSERT INTO customer_rates(customer_id,product_id,custom_unit_price,updated_at)
                VALUES($1,$2,$3,CURRENT_TIMESTAMP)
                ON CONFLICT (customer_id,product_id)
                DO UPDATE SET custom_unit_price=EXCLUDED.custom_unit_price,updated_at=CURRENT_TIMESTAMP`, [b.customerId, item.productId, item.unitPrice]);
        }
        await applyCustomerCredits(client, Number(b.customerId));
        await client.query('COMMIT');
        if (b.orderId) {
            await pool.query(`UPDATE orders SET bill_id=$1 WHERE order_id=$2`, [billId, b.orderId]);
        }
        await addAudit(req, 'GENERATE_BILL', 'bill', billId, `Customer=${b.customerId}; amount=${b.final}; mode=${b.mode}; order=${b.orderId || ''}`);
        res.json({ id: billId });
    } catch (error) { await client.query('ROLLBACK'); next(error); } finally { client.release(); }
});

app.put('/api/bills/:id', requireSuperAdmin, async (req, res, next) => {
    let client;
    let transactionStarted = false;
    try {
        const billId = Number(req.params.id);
        const body = req.body || {};
        const discountPct = Number(body.discountPct);
        const dueDate = body.dueDate ? String(body.dueDate).trim() : null;
        const dateValue = dueDate ? new Date(`${dueDate}T00:00:00.000Z`) : null;
        const validDueDate = !dueDate ||
            (/^\d{4}-\d{2}-\d{2}$/.test(dueDate) && !Number.isNaN(dateValue.getTime()) &&
                dateValue.toISOString().slice(0, 10) === dueDate);
        if (!Number.isSafeInteger(billId) || billId < 1 ||
            !Number.isFinite(discountPct) || discountPct < 0 || discountPct > 50 ||
            Math.abs(discountPct * 100 - Math.round(discountPct * 100)) > 0.00001 ||
            !validDueDate || !Array.isArray(body.items) || body.items.length < 1 || body.items.length > 100) {
            return res.status(400).json({ error: 'Enter valid bill items, discount, and due date.' });
        }

        const maxMoneyCents = 999999999999;
        const items = [];
        let subtotalCents = 0;
        for (const item of body.items) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
                return res.status(400).json({ error: 'Each bill item must be an object with product details.' });
            }
            const productId = Number(item.productId);
            const quantity = Number(item.qty);
            const unitPrice = Number(item.unitPrice);
            const unitPriceCents = Math.round(unitPrice * 100);
            if (!Number.isSafeInteger(productId) || productId < 1 ||
                !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 2147483647 ||
                !Number.isFinite(unitPrice) || unitPrice <= 0 ||
                Math.abs(unitPrice * 100 - unitPriceCents) > 0.00001 ||
                unitPriceCents > 9999999999) {
                return res.status(400).json({ error: 'Each bill item needs a valid product, positive whole quantity, and price.' });
            }
            const lineCents = unitPriceCents * quantity;
            if (!Number.isSafeInteger(lineCents) || lineCents > maxMoneyCents) {
                return res.status(400).json({ error: 'A bill item total exceeds the supported amount.' });
            }
            subtotalCents += lineCents;
            if (!Number.isSafeInteger(subtotalCents) || subtotalCents > maxMoneyCents) {
                return res.status(400).json({ error: 'The bill total exceeds the supported amount.' });
            }
            items.push({
                productId,
                quantity,
                unitPrice: unitPriceCents / 100,
                subtotal: lineCents / 100
            });
        }

        const discountCents = Math.round(subtotalCents * discountPct / 100);
        const afterDiscountCents = subtotalCents - discountCents;
        client = await pool.connect();
        await client.query('BEGIN');
        transactionStarted = true;
        const billResult = await client.query(`SELECT bill_id,customer_id,COALESCE(paid_amount,0) paid_amount,
            payment_status,tax_pct FROM bills WHERE bill_id=$1 FOR UPDATE`, [billId]);
        if (!billResult.rows.length) return res.status(404).json({ error: 'Bill not found.' });
        const bill = billResult.rows[0];
        if (Number(bill.paid_amount) !== 0 || bill.payment_status !== 'Unpaid') {
            return res.status(409).json({ error: 'Only unpaid bills with no payment recorded can be edited.' });
        }

        const previousItems = await client.query(
            'SELECT product_id,quantity FROM bill_items WHERE bill_id=$1',
            [billId]
        );
        const previousQuantities = new Map();
        const updatedQuantities = new Map();
        previousItems.rows.forEach(item => {
            const productId = Number(item.product_id);
            previousQuantities.set(productId, (previousQuantities.get(productId) || 0) + Number(item.quantity));
        });
        items.forEach(item => {
            updatedQuantities.set(item.productId, (updatedQuantities.get(item.productId) || 0) + item.quantity);
        });
        const productIds = [...new Set([...previousQuantities.keys(), ...updatedQuantities.keys()])].sort((a, b) => a - b);
        const productResult = await client.query(
            'SELECT product_id,stock_qty FROM products WHERE product_id=ANY($1::int[]) ORDER BY product_id FOR UPDATE',
            [productIds]
        );
        if (productResult.rows.length !== productIds.length) {
            return res.status(400).json({ error: 'One or more selected products are no longer available.' });
        }
        const products = new Map(productResult.rows.map(product => [Number(product.product_id), Number(product.stock_qty)]));
        for (const productId of productIds) {
            const delta = (updatedQuantities.get(productId) || 0) - (previousQuantities.get(productId) || 0);
            const newStock = products.get(productId) - delta;
            if (newStock < 0) {
                return res.status(409).json({ error: `Insufficient stock for product ID ${productId}.` });
            }
            if (newStock > 2147483647) {
                return res.status(409).json({ error: `Stock for product ID ${productId} exceeds the supported quantity.` });
            }
        }

        for (const productId of productIds) {
            const delta = (updatedQuantities.get(productId) || 0) - (previousQuantities.get(productId) || 0);
            if (delta > 0) {
                await client.query('UPDATE products SET stock_qty=stock_qty-$1 WHERE product_id=$2', [delta, productId]);
                await client.query(`INSERT INTO inventory_log(product_id,change_type,quantity,remarks)
                    VALUES($1,'Sale',$2,$3)`, [productId, -delta, `Additional stock for edited Bill #${billId}`]);
            } else if (delta < 0) {
                await client.query('UPDATE products SET stock_qty=stock_qty+$1 WHERE product_id=$2', [-delta, productId]);
                await client.query(`INSERT INTO inventory_log(product_id,change_type,quantity,remarks)
                    VALUES($1,'Return',$2,$3)`, [productId, -delta, `Stock returned from edited Bill #${billId}`]);
            }
        }

        await client.query('DELETE FROM bill_items WHERE bill_id=$1', [billId]);
        for (const item of items) {
            await client.query(`INSERT INTO bill_items(bill_id,product_id,quantity,unit_price,subtotal)
                VALUES($1,$2,$3,$4,$5)`,
            [billId, item.productId, item.quantity, item.unitPrice.toFixed(2), item.subtotal.toFixed(2)]);
        }
        const taxPct = Number(bill.tax_pct) || 0;
        const taxCents = Math.round(afterDiscountCents * taxPct / 100);
        const finalCents = afterDiscountCents + taxCents;
        if (!Number.isSafeInteger(finalCents) || finalCents > maxMoneyCents) {
            return res.status(400).json({ error: 'The final bill amount exceeds the supported amount.' });
        }
        const total = (subtotalCents / 100).toFixed(2);
        const final = (finalCents / 100).toFixed(2);
        const updatedBill = await client.query(`UPDATE bills SET total_amount=$1,discount_pct=$2,
            final_amount=$3,paid_amount=0,balance_amount=$3,payment_status='Unpaid',due_date=$4
            WHERE bill_id=$5 AND COALESCE(paid_amount,0)=0 RETURNING bill_id`,
        [total, discountPct.toFixed(2), final, dueDate, billId]);
        if (!updatedBill.rows.length) return res.status(409).json({ error: 'This bill can no longer be edited.' });
        await addAudit(req, 'EDIT_UNPAID_BILL', 'bill', billId,
            `Subtotal=${total}; discount=${discountPct.toFixed(2)}; total=${final}; itemCount=${items.length}`, client);
        await client.query('COMMIT');
        transactionStarted = false;
        res.json({ id: billId, total: Number(total), final: Number(final) });
    } catch (error) {
        if (transactionStarted) {
            await client.query('ROLLBACK');
            transactionStarted = false;
        }
        next(error);
    } finally {
        if (client) {
            if (transactionStarted) await client.query('ROLLBACK');
            client.release();
        }
    }
});

app.post('/api/bills/:id/pay', requireAuth, async (req, res, next) => {
    let client;
    let transactionStarted = false;
    try {
        const body = req.body || {};
        const amountInput = body.amount;
        const amount = Number(amountInput);
        const mode = body.mode || 'Cash';
        const dueDate = body.dueDate ? String(body.dueDate).trim() : null;
        const parsedDueDate = dueDate ? new Date(`${dueDate}T00:00:00.000Z`) : null;
        if (dueDate && (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) ||
            Number.isNaN(parsedDueDate.getTime()) || parsedDueDate.toISOString().slice(0, 10) !== dueDate)) {
            return res.status(400).json({ error: 'Enter a valid collection due date.' });
        }
        if (amountInput === undefined || amountInput === null || String(amountInput).trim() === '' || !Number.isFinite(amount) || amount < 0) {
            return res.status(400).json({ error: 'Enter a valid amount of zero or more.' });
        }
        client = await pool.connect();
        await client.query('BEGIN');
        transactionStarted = true;
        const bill = await client.query(`SELECT final_amount,COALESCE(paid_amount,0) paid_amount
            FROM bills WHERE bill_id=$1 FOR UPDATE`, [req.params.id]);
        if (!bill.rows.length) return res.status(404).json({ error: 'Bill not found' });

        const currentPaid = Number(bill.rows[0].paid_amount) || 0;
        const currentPending = Number(bill.rows[0].final_amount) - currentPaid;
        if (amount > currentPending) {
            return res.status(400).json({ error: 'Paid amount cannot exceed the pending amount.' });
        }
        if (amount === 0) {
            const balanceAmount = Math.max(currentPending, 0);
            if (balanceAmount > 0 && !dueDate) {
                return res.status(400).json({ error: 'Collection Due Date is required for a remaining balance.' });
            }
            const status = balanceAmount === 0 ? 'Paid' : currentPaid > 0 ? 'Partial' : 'Unpaid';
            const savedDueDate = balanceAmount === 0 ? null : dueDate;
            await client.query('UPDATE bills SET due_date=$1 WHERE bill_id=$2', [savedDueDate, req.params.id]);
            await addAudit(req, 'UPDATE_BILL_DUE_DATE', 'bill', Number(req.params.id),
                `Updated due date without collecting payment; balance=${balanceAmount}; dueDate=${savedDueDate || 'cleared'}`, client);
            await client.query('COMMIT');
            transactionStarted = false;
            return res.json({ paidAmount: currentPaid, balanceAmount, status, dueDate: savedDueDate });
        }
        const paidAmount = Math.min(Number(bill.rows[0].final_amount), currentPaid + amount);
        const balanceAmount = Math.max(Number(bill.rows[0].final_amount) - paidAmount, 0);
        const status = balanceAmount === 0 ? 'Paid' : 'Partial';
        if (balanceAmount > 0 && !dueDate) {
            return res.status(400).json({ error: 'Collection Due Date is required for a remaining balance.' });
        }
        const savedDueDate = balanceAmount === 0 ? null : dueDate;
        await client.query(`UPDATE bills SET paid_amount=$1,balance_amount=$2,payment_status=$3,
            payment_mode=$4,paid_by=$5,due_date=$6 WHERE bill_id=$7`,
        [paidAmount, balanceAmount, status, mode, req.user.userId, savedDueDate, req.params.id]);
        await addAudit(req, 'COLLECT_PAYMENT', 'bill', Number(req.params.id),
            `Collected ${amount}; paid=${paidAmount}; balance=${balanceAmount}; mode=${mode}; dueDate=${savedDueDate || 'cleared'}`, client);
        await client.query('COMMIT');
        transactionStarted = false;
        res.json({ paidAmount, balanceAmount, status, dueDate: savedDueDate });
    } catch (error) {
        if (transactionStarted) {
            await client.query('ROLLBACK');
            transactionStarted = false;
        }
        next(error);
    } finally {
        if (client) {
            if (transactionStarted) await client.query('ROLLBACK');
            client.release();
        }
    }
});

app.post('/api/inventory', requireAuth, async (req, res, next) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const e = req.body;
        await client.query(`INSERT INTO inventory_log(product_id,change_type,quantity,remarks) VALUES($1,$2,$3,$4)`, [e.productId, e.type, e.qty, e.remarks]);
        await client.query('UPDATE products SET stock_qty=GREATEST(stock_qty+$1,0) WHERE product_id=$2', [e.qty, e.productId]);
        await client.query('COMMIT');
        res.json({ ok: true });
    } catch (error) { await client.query('ROLLBACK'); next(error); } finally { client.release(); }
});

app.post('/api/orders', requireAuth, async (req, res, next) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const o = req.body;
        const order = await client.query(`INSERT INTO orders(customer_id,order_date,delivery_status,delivery_date,notes,created_by)
            VALUES($1,$2,$3,$4,$5,$6) RETURNING order_id`, [o.customerId, o.orderDate, o.deliveryStatus || 'Pending', o.deliveryDate || null, o.notes || null, req.user.userId]);
        const orderId = order.rows[0].order_id;
        for (const item of o.items || []) {
            await client.query(`INSERT INTO order_items(order_id,product_id,quantity,unit_price,subtotal)
                VALUES($1,$2,$3,$4,$5)`, [orderId, item.productId, item.qty, item.unitPrice, item.subtotal]);
        }
        await client.query('COMMIT');
        await addAudit(req, 'RECORD_ORDER', 'order', orderId, `Customer=${o.customerId}; date=${o.orderDate}; status=${o.deliveryStatus || 'Pending'}`);
        res.json({ id: orderId });
    } catch (error) { await client.query('ROLLBACK'); next(error); } finally { client.release(); }
});

app.put('/api/orders/:id', requireAuth, async (req, res, next) => {
    const client = await pool.connect();
    try {
        const items = Array.isArray(req.body.items) ? req.body.items : [];
        const customerId = Number(req.body.customerId);
        if (!Number.isInteger(customerId) || !items.length || items.length > 100) {
            return res.status(400).json({ error: 'Select a customer and add at least one item.' });
        }
        await client.query('BEGIN');
        const existing = await client.query('SELECT bill_id FROM orders WHERE order_id=$1 FOR UPDATE', [req.params.id]);
        if (!existing.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Order not found.' });
        }
        if (existing.rows[0].bill_id) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Billed orders cannot be edited.' });
        }
        await client.query(`UPDATE orders SET customer_id=$1,order_date=$2,delivery_date=$3,notes=$4 WHERE order_id=$5`,
            [customerId, req.body.orderDate, req.body.deliveryDate || null, String(req.body.notes || '').trim() || null, req.params.id]);
        await client.query('DELETE FROM order_items WHERE order_id=$1', [req.params.id]);
        for (const item of items) {
            const productId = Number(item.productId);
            const quantity = Number(item.qty);
            const unitPrice = Number(item.unitPrice);
            if (!Number.isInteger(productId) || !Number.isInteger(quantity) || quantity <= 0 || !Number.isFinite(unitPrice) || unitPrice < 0) {
                throw new Error('Each order item must have a valid product, quantity, and rate.');
            }
            await client.query(`INSERT INTO order_items(order_id,product_id,quantity,unit_price,subtotal)
                VALUES($1,$2,$3,$4,$5)`, [req.params.id, productId, quantity, unitPrice, quantity * unitPrice]);
        }
        await client.query('COMMIT');
        await addAudit(req, 'EDIT_ORDER', 'order', Number(req.params.id), `Customer=${customerId}; items=${items.length}`);
        res.json({ ok: true });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.message.startsWith('Each order item')) return res.status(400).json({ error: error.message });
        next(error);
    } finally { client.release(); }
});

app.post('/api/orders/:id/status', requireAuth, async (req, res, next) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const status = req.body.deliveryStatus || 'Pending';
        const deliveryDate = req.body.deliveryDate || null;
        const orderResult = await client.query('SELECT customer_id, bill_id FROM orders WHERE order_id=$1', [req.params.id]);
        if (!orderResult.rows.length) return res.status(404).json({ error: 'Order not found.' });

        const order = orderResult.rows[0];
        await client.query(`UPDATE orders SET delivery_status=$1,delivery_date=$2 WHERE order_id=$3`, [status, deliveryDate, req.params.id]);

        if (status === 'Delivered' && !order.bill_id) {
            const items = await client.query(`SELECT product_id,quantity,unit_price,subtotal FROM order_items WHERE order_id=$1`, [req.params.id]);
            const total = items.rows.reduce((sum, item) => sum + Number(item.subtotal), 0);
            const bill = await client.query(`INSERT INTO bills(customer_id,bill_date,due_date,total_amount,discount_pct,tax_pct,final_amount,paid_amount,balance_amount,payment_status,payment_mode,created_by)
                VALUES($1,CURRENT_DATE,NULL,$2,0,0,$2,0,$2,'Unpaid','Cash',$3) RETURNING bill_id`, [order.customer_id, total, req.user.userId]);
            const billId = bill.rows[0].bill_id;
            for (const item of items.rows) {
                await client.query(`INSERT INTO bill_items(bill_id,product_id,quantity,unit_price,subtotal) VALUES($1,$2,$3,$4,$5)`, [billId, item.product_id, item.quantity, item.unit_price, item.subtotal]);
            }
            await applyCustomerCredits(client, Number(order.customer_id));
            await client.query(`UPDATE orders SET bill_id=$1 WHERE order_id=$2`, [billId, req.params.id]);
            await addAudit(req, 'GENERATE_BILL', 'bill', billId, `Auto-generated from delivered order=${req.params.id}; amount=${total}`);
        }

        await client.query('COMMIT');
        await addAudit(req, 'UPDATE_ORDER_STATUS', 'order', Number(req.params.id), `Status=${status}; deliveryDate=${deliveryDate || ''}`);
        res.json({ ok: true });
    } catch (error) { await client.query('ROLLBACK'); next(error); } finally { client.release(); }
});

app.get('/', (_req, res) => res.sendFile(path.join(__dirname, '..', 'landing.html')));
app.use(express.static(path.join(__dirname, '..')));
app.use((error, _req, res, _next) => { console.error(error); res.status(500).json({ error: error.message }); });

const port = Number(process.env.PORT || 3000);
initDatabase().then(() => {
    app.listen(port, () => console.log(`Wholesale Shop running at http://localhost:${port}`));
}).catch(error => { console.error('Database initialization failed:', error); process.exit(1); });
