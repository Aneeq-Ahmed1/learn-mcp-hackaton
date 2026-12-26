import type { Client } from "pg";

// The ten fixed business questions accepted by answer_business_question and
// compare_designs. Every question maps to reviewed SQL with a $1 org_id
// parameter; no SQL text ever comes from the model.
export const BUSINESS_QUESTIONS = [
	"monthly_revenue",
	"top_products",
	"best_customers",
	"sales_by_category",
	"average_order_value",
	"orders_per_customer",
	"revenue_by_city",
	"product_units_sold",
	"customer_last_order",
	"monthly_order_counts",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export type SalesRow = Record<string, string | number | null>;

type Queryable = Pick<Client, "query">;

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

export const DEFAULT_ORDER_PAGE_SIZE = 20;
export const MAX_ORDER_PAGE_SIZE = 50;
export const MAX_ORDER_ITEMS = 50;
export const MAX_ORDER_ITEM_QUANTITY = 10_000;

// A business-rule failure the model can fix (a bad cursor, an unknown customer
// or product). The tool returns it as a recoverable tool error, never as a
// database error, and forTenant rolls back any writes in the transaction.
export class SalesToolError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SalesToolError";
	}
}

export type OrderSummaryRow = {
	order_id: string;
	order_date: string;
	customer_id: string;
	customer_name: string;
	product_count: number;
	units: number;
	total: number;
};

export type ListOrdersInput = {
	from_date?: string;
	to_date?: string;
	customer_id?: string;
	product_id?: string;
	cursor?: string;
	limit?: number;
};

export type ListOrdersResult = {
	orders: OrderSummaryRow[];
	count: number;
	next_cursor: string | null;
};

export type SalesSummary = {
	group_by: SummaryGroup;
	rows: SalesRow[];
	count: number;
};

export type CreateOrderItemInput = {
	product_id: string;
	quantity: number;
};

export type CreateOrderInput = {
	customer_id: string;
	order_date?: string;
	items: CreateOrderItemInput[];
};

export type CreatedOrderItem = {
	product_id: string;
	product_name: string;
	quantity: number;
	unit_price: number;
	line_total: number;
};

export type CreatedOrder = {
	order_id: string;
	customer_id: string;
	customer_name: string;
	order_date: string;
	items: CreatedOrderItem[];
	item_count: number;
	total_quantity: number;
	total: number;
};

const NORMALIZED_QUERIES: Record<BusinessQuestion, string> = {
	monthly_revenue: `
		SELECT
			to_char(o.order_date, 'YYYY-MM') AS month,
			ROUND(SUM(oi.quantity * oi.unit_price)::numeric, 2)::float8 AS revenue,
			COUNT(DISTINCT o.order_id)::int AS orders
		FROM public.orders o
		JOIN public.order_items oi
			ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE o.org_id = $1
		GROUP BY 1
		ORDER BY 1
	`,
	top_products: `
		SELECT
			p.name AS product,
			c.name AS category,
			SUM(oi.quantity)::int AS units_sold,
			ROUND(SUM(oi.quantity * oi.unit_price)::numeric, 2)::float8 AS revenue
		FROM public.order_items oi
		JOIN public.orders o
			ON o.org_id = oi.org_id AND o.order_id = oi.order_id
		JOIN public.products p
			ON p.org_id = oi.org_id AND p.product_id = oi.product_id
		JOIN public.categories c
			ON c.org_id = p.org_id AND c.category_id = p.category_id
		WHERE oi.org_id = $1
		GROUP BY p.product_id, p.name, c.name
		ORDER BY revenue DESC, product ASC
		LIMIT 10
	`,
	best_customers: `
		SELECT
			c.name AS customer,
			c.city AS city,
			COUNT(DISTINCT o.order_id)::int AS orders,
			ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric, 2)::float8 AS total_spent
		FROM public.customers c
		LEFT JOIN public.orders o
			ON o.org_id = c.org_id AND o.customer_id = c.customer_id
		LEFT JOIN public.order_items oi
			ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE c.org_id = $1
		GROUP BY c.customer_id, c.name, c.city
		ORDER BY total_spent DESC, customer ASC
		LIMIT 10
	`,
	sales_by_category: `
		SELECT
			c.name AS category,
			SUM(oi.quantity)::int AS units_sold,
			ROUND(SUM(oi.quantity * oi.unit_price)::numeric, 2)::float8 AS revenue
		FROM public.categories c
		JOIN public.products p
			ON p.org_id = c.org_id AND p.category_id = c.category_id
		JOIN public.order_items oi
			ON oi.org_id = p.org_id AND oi.product_id = p.product_id
		WHERE c.org_id = $1
		GROUP BY c.category_id, c.name
		ORDER BY revenue DESC, category ASC
	`,
	average_order_value: `
		SELECT
			COUNT(*)::int AS order_count,
			ROUND(AVG(order_total)::numeric, 2)::float8 AS average_order_value
		FROM (
			SELECT o.order_id, SUM(oi.quantity * oi.unit_price) AS order_total
			FROM public.orders o
			JOIN public.order_items oi
				ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY o.order_id
		) totals
	`,
	orders_per_customer: `
		SELECT
			c.name AS customer,
			COUNT(DISTINCT o.order_id)::int AS orders,
			MIN(o.order_date)::text AS first_order,
			MAX(o.order_date)::text AS last_order
		FROM public.customers c
		LEFT JOIN public.orders o
			ON o.org_id = c.org_id AND o.customer_id = c.customer_id
		WHERE c.org_id = $1
		GROUP BY c.customer_id, c.name
		ORDER BY orders DESC, customer ASC
	`,
	revenue_by_city: `
		SELECT
			c.city AS city,
			COUNT(DISTINCT o.order_id)::int AS orders,
			ROUND(SUM(oi.quantity * oi.unit_price)::numeric, 2)::float8 AS revenue
		FROM public.customers c
		JOIN public.orders o
			ON o.org_id = c.org_id AND o.customer_id = c.customer_id
		JOIN public.order_items oi
			ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE c.org_id = $1
		GROUP BY c.city
		ORDER BY revenue DESC, city ASC
	`,
	product_units_sold: `
		SELECT
			p.name AS product,
			SUM(oi.quantity)::int AS units_sold
		FROM public.products p
		JOIN public.order_items oi
			ON oi.org_id = p.org_id AND oi.product_id = p.product_id
		WHERE p.org_id = $1
		GROUP BY p.product_id, p.name
		ORDER BY units_sold DESC, product ASC
	`,
	customer_last_order: `
		SELECT
			c.name AS customer,
			MAX(o.order_date)::text AS last_order_date
		FROM public.customers c
		JOIN public.orders o
			ON o.org_id = c.org_id AND o.customer_id = c.customer_id
		WHERE c.org_id = $1
		GROUP BY c.customer_id, c.name
		ORDER BY last_order_date DESC, customer ASC
	`,
	monthly_order_counts: `
		SELECT
			to_char(o.order_date, 'YYYY-MM') AS month,
			COUNT(DISTINCT o.order_id)::int AS orders,
			SUM(oi.quantity)::int AS units_sold
		FROM public.orders o
		JOIN public.order_items oi
			ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE o.org_id = $1
		GROUP BY 1
		ORDER BY 1
	`,
};

// The flat queries are deliberately written against staging.flat_sales the way
// someone would query the messy spreadsheet, so compare_designs can show where
// its repeated facts and multi-valued cells change the answer.
const FLAT_QUERIES: Record<BusinessQuestion, string> = {
	monthly_revenue: `
		SELECT
			to_char(order_date, 'YYYY-MM') AS month,
			ROUND(SUM(quantity * product_price)::numeric, 2)::float8 AS revenue,
			COUNT(DISTINCT order_id)::int AS orders
		FROM staging.flat_sales
		WHERE org_id = $1
		GROUP BY 1
		ORDER BY 1
	`,
	top_products: `
		SELECT
			product_name AS product,
			category_name AS category,
			SUM(quantity)::int AS units_sold,
			ROUND(SUM(quantity * product_price)::numeric, 2)::float8 AS revenue
		FROM staging.flat_sales
		WHERE org_id = $1
		GROUP BY product_name, category_name
		ORDER BY revenue DESC, product ASC
		LIMIT 10
	`,
	best_customers: `
		SELECT
			customer_name AS customer,
			customer_city AS city,
			COUNT(DISTINCT order_id)::int AS orders,
			ROUND(SUM(quantity * product_price)::numeric, 2)::float8 AS total_spent
		FROM staging.flat_sales
		WHERE org_id = $1
		GROUP BY customer_name, customer_city
		ORDER BY total_spent DESC, customer ASC
		LIMIT 10
	`,
	sales_by_category: `
		SELECT
			category_name AS category,
			SUM(quantity)::int AS units_sold,
			ROUND(SUM(quantity * product_price)::numeric, 2)::float8 AS revenue
		FROM staging.flat_sales
		WHERE org_id = $1
		GROUP BY category_name
		ORDER BY revenue DESC, category ASC
	`,
	average_order_value: `
		SELECT
			COUNT(*)::int AS order_count,
			ROUND(AVG(order_total)::numeric, 2)::float8 AS average_order_value
		FROM (
			SELECT order_id, SUM(quantity * product_price) AS order_total
			FROM staging.flat_sales
			WHERE org_id = $1
			GROUP BY order_id
		) totals
	`,
	orders_per_customer: `
		SELECT
			customer_name AS customer,
			COUNT(DISTINCT order_id)::int AS orders,
			MIN(order_date)::text AS first_order,
			MAX(order_date)::text AS last_order
		FROM staging.flat_sales
		WHERE org_id = $1
		GROUP BY customer_name, customer_city
		ORDER BY orders DESC, customer ASC
	`,
	revenue_by_city: `
		SELECT
			customer_city AS city,
			COUNT(DISTINCT order_id)::int AS orders,
			ROUND(SUM(quantity * product_price)::numeric, 2)::float8 AS revenue
		FROM staging.flat_sales
		WHERE org_id = $1
		GROUP BY customer_city
		ORDER BY revenue DESC, city ASC
	`,
	product_units_sold: `
		SELECT
			product_name AS product,
			SUM(quantity)::int AS units_sold
		FROM staging.flat_sales
		WHERE org_id = $1
		GROUP BY product_name
		ORDER BY units_sold DESC, product ASC
	`,
	customer_last_order: `
		SELECT
			customer_name AS customer,
			MAX(order_date)::text AS last_order_date
		FROM staging.flat_sales
		WHERE org_id = $1
		GROUP BY customer_name, customer_city
		ORDER BY last_order_date DESC, customer ASC
	`,
	monthly_order_counts: `
		SELECT
			to_char(order_date, 'YYYY-MM') AS month,
			COUNT(DISTINCT order_id)::int AS orders,
			SUM(quantity)::int AS units_sold
		FROM staging.flat_sales
		WHERE org_id = $1
		GROUP BY 1
		ORDER BY 1
	`,
};

async function runRows(
	client: Queryable,
	sql: string,
	orgId: string,
): Promise<SalesRow[]> {
	const result = await client.query<SalesRow>(sql, [orgId]);
	return result.rows;
}

export async function answerBusinessQuestion(
	client: Queryable,
	orgId: string,
	question: BusinessQuestion,
): Promise<SalesRow[]> {
	return runRows(client, NORMALIZED_QUERIES[question], orgId);
}

function rowsEqual(left: SalesRow[], right: SalesRow[]): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

export type DesignComparison = {
	question: BusinessQuestion;
	matches: boolean;
	flat: SalesRow[];
	normalized: SalesRow[];
	differences: string[];
	anomalies: string[];
};

const DESIGN_STATS_SQL = `
		SELECT
			(SELECT COUNT(*)::int FROM staging.flat_sales
			 WHERE org_id = $1
			   AND (product_name LIKE '%,%' OR category_name LIKE '%,%')) AS multi_value_cells,
			(SELECT COUNT(*)::int FROM (
				SELECT customer_email
				FROM staging.flat_sales
				WHERE org_id = $1
				GROUP BY customer_email
				HAVING COUNT(DISTINCT customer_city) > 1
			) customers) AS inconsistent_city_customers,
			(SELECT COUNT(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_rows,
			(SELECT COUNT(*)::int FROM public.customers WHERE org_id = $1) AS customer_rows,
			(SELECT COUNT(*)::int FROM public.products WHERE org_id = $1) AS product_rows,
			(SELECT COUNT(*)::int FROM public.order_items WHERE org_id = $1) AS order_item_rows
		`;

export async function compareDesigns(
	client: Queryable,
	orgId: string,
	question: BusinessQuestion,
): Promise<DesignComparison> {
	const [flat, normalized] = await Promise.all([
		runRows(client, FLAT_QUERIES[question], orgId),
		runRows(client, NORMALIZED_QUERIES[question], orgId),
	]);
	const matches = rowsEqual(flat, normalized);
	const differences: string[] = [];
	if (!matches) {
		differences.push(
			`The flat table returns ${flat.length} row(s) and the normalized tables return ${normalized.length} row(s); the values differ.`,
		);
	}

	const statsResult = await client.query<{
		multi_value_cells: number;
		inconsistent_city_customers: number;
		flat_rows: number;
		customer_rows: number;
		product_rows: number;
		order_item_rows: number;
	}>(DESIGN_STATS_SQL, [orgId]);
	const stats = statsResult.rows[0];

	const anomalies: string[] = [];
	if (stats.multi_value_cells > 0) {
		anomalies.push(
			`${stats.multi_value_cells} flat row(s) put more than one value in a product or category cell; the normalized tables store one product and one category per row.`,
		);
	}
	if (stats.inconsistent_city_customers > 0) {
		anomalies.push(
			`${stats.inconsistent_city_customers} customer(s) appear with more than one city in the flat table; the normalized customers table keeps one canonical row per customer.`,
		);
	}
	anomalies.push(
		`The flat table repeats customer and product facts across ${stats.flat_rows} rows; the normalized design uses ${stats.customer_rows} customer(s), ${stats.product_rows} product(s) and ${stats.order_item_rows} order item row(s).`,
	);
	if (!matches) {
		anomalies.push(
			"This question returns different results from the flat table and the normalized tables.",
		);
	} else {
		anomalies.push(
			"Totals match for this question, but the flat table still carries the structural anomalies above.",
		);
	}

	return {
		question,
		matches,
		flat,
		normalized,
		differences,
		anomalies,
	};
}

// Newest orders first, with the keyset (order_date, order_id) as the stable
// cursor. Every optional filter is parameterized; org_id is always the first
// predicate and parameter, even though RLS also filters the rows.
const LIST_ORDERS_SQL = `
	SELECT
		o.order_id,
		o.order_date::text AS order_date,
		o.customer_id,
		c.name AS customer_name,
		COUNT(oi.product_id)::int AS product_count,
		COALESCE(SUM(oi.quantity), 0)::int AS units,
		ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric, 2)::float8 AS total
	FROM public.orders o
	JOIN public.customers c
		ON c.org_id = o.org_id AND c.customer_id = o.customer_id
	LEFT JOIN public.order_items oi
		ON oi.org_id = o.org_id AND oi.order_id = o.order_id
	WHERE o.org_id = $1
		AND ($2::date IS NULL OR o.order_date >= $2::date)
		AND ($3::date IS NULL OR o.order_date <= $3::date)
		AND ($4::text IS NULL OR o.customer_id = $4)
		AND ($5::text IS NULL OR EXISTS (
			SELECT 1
			FROM public.order_items filtered
			WHERE filtered.org_id = o.org_id
				AND filtered.order_id = o.order_id
				AND filtered.product_id = $5
		))
		AND (
			$6::date IS NULL
			OR (o.order_date, o.order_id) < ($6::date, $7::text)
		)
	GROUP BY o.org_id, o.order_id, o.order_date, o.customer_id, c.name
	ORDER BY o.order_date DESC, o.order_id DESC
	LIMIT $8
`;

const SUMMARY_QUESTIONS: Record<SummaryGroup, BusinessQuestion> = {
	month: "monthly_revenue",
	product: "top_products",
	customer: "best_customers",
};

function isIsoDate(value: string): boolean {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) return false;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	if (month < 1 || month > 12 || day < 1 || day > 31) return false;
	const date = new Date(0);
	date.setUTCHours(0, 0, 0, 0);
	date.setUTCFullYear(year, month - 1, day);
	return (
		date.getUTCFullYear() === year &&
		date.getUTCMonth() === month - 1 &&
		date.getUTCDate() === day
	);
}

type OrderCursor = {
	order_date: string;
	order_id: string;
};

function base64UrlEncode(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function base64UrlDecode(value: string): string {
	const padded = value
		.replace(/-/g, "+")
		.replace(/_/g, "/")
		.padEnd(Math.ceil(value.length / 4) * 4, "=");
	const binary = atob(padded);
	const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
	return new TextDecoder().decode(bytes);
}

export function encodeOrderCursor(
	row: Pick<OrderSummaryRow, "order_date" | "order_id">,
): string {
	return base64UrlEncode(
		JSON.stringify({ order_date: row.order_date, order_id: row.order_id }),
	);
}

export function decodeOrderCursor(cursor: string): OrderCursor | null {
	if (cursor.length === 0 || cursor.length > 300) return null;
	try {
		const parsed = JSON.parse(base64UrlDecode(cursor)) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return null;
		}
		const { order_date, order_id } = parsed as Record<string, unknown>;
		if (
			typeof order_date !== "string" ||
			!isIsoDate(order_date) ||
			typeof order_id !== "string" ||
			order_id.length === 0 ||
			order_id.length > 100
		) {
			return null;
		}
		return { order_date, order_id };
	} catch {
		return null;
	}
}

export async function listOrders(
	client: Queryable,
	orgId: string,
	input: ListOrdersInput,
): Promise<ListOrdersResult> {
	const limit = input.limit ?? DEFAULT_ORDER_PAGE_SIZE;
	let cursor: OrderCursor | null = null;
	if (input.cursor !== undefined) {
		cursor = decodeOrderCursor(input.cursor);
		if (!cursor) {
			throw new SalesToolError(
				"Invalid cursor. Omit cursor to start at the newest order, or pass the next_cursor value from a previous list_orders result.",
			);
		}
	}

	const result = await client.query<OrderSummaryRow>(LIST_ORDERS_SQL, [
		orgId,
		input.from_date ?? null,
		input.to_date ?? null,
		input.customer_id ?? null,
		input.product_id ?? null,
		cursor?.order_date ?? null,
		cursor?.order_id ?? null,
		limit + 1,
	]);
	const rows = result.rows;
	const hasMore = rows.length > limit;
	const orders = hasMore ? rows.slice(0, limit) : rows;
	const last = orders[orders.length - 1];
	return {
		orders,
		count: orders.length,
		next_cursor: hasMore && last ? encodeOrderCursor(last) : null,
	};
}

export async function getSalesSummary(
	client: Queryable,
	orgId: string,
	groupBy: SummaryGroup,
): Promise<SalesSummary> {
	const question = SUMMARY_QUESTIONS[groupBy];
	const rows = await answerBusinessQuestion(client, orgId, question);
	return { group_by: groupBy, rows, count: rows.length };
}

const FIND_CUSTOMER_SQL = `
	SELECT customer_id, name
	FROM public.customers
	WHERE org_id = $1 AND customer_id = $2
`;

const INSERT_ORDER_SQL = `
	INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
	VALUES ($1, $2, $3, $4::date)
	RETURNING order_id
`;

// Copy products.current_price into order_items.unit_price in the same
// transaction as the header insert. A missing or other-company product
// returns no row, so the caller rolls the whole order back.
const INSERT_ORDER_ITEM_SQL = `
	INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
	SELECT $1, $2, p.product_id, $4, p.current_price
	FROM public.products p
	WHERE p.org_id = $1 AND p.product_id = $3
	RETURNING product_id
`;

const GET_ORDER_ITEMS_SQL = `
	SELECT
		oi.product_id,
		p.name AS product_name,
		oi.quantity,
		oi.unit_price::text AS unit_price
	FROM public.order_items oi
	JOIN public.products p
		ON p.org_id = oi.org_id AND p.product_id = oi.product_id
	WHERE oi.org_id = $1 AND oi.order_id = $2
	ORDER BY p.name, oi.product_id
`;

function roundMoney(value: number): number {
	return Math.round((value + Number.EPSILON) * 100) / 100;
}

function newOrderId(): string {
	return `ORD-${crypto
		.randomUUID()
		.replace(/-/g, "")
		.slice(0, 16)
		.toUpperCase()}`;
}

// Insert the order header and all of its lines inside the transaction opened
// by forTenant. If any product is missing (including one that belongs to
// another company and is hidden by RLS), the thrown SalesToolError makes
// forTenant roll back the header and every line already inserted.
export async function createOrder(
	client: Queryable,
	orgId: string,
	input: CreateOrderInput,
): Promise<CreatedOrder> {
	const seen = new Set<string>();
	for (const item of input.items) {
		if (seen.has(item.product_id)) {
			throw new SalesToolError(
				`Duplicate product_id "${item.product_id}". List each product once with its total quantity.`,
			);
		}
		seen.add(item.product_id);
	}

	const customerResult = await client.query<{
		customer_id: string;
		name: string;
	}>(FIND_CUSTOMER_SQL, [orgId, input.customer_id]);
	const customer = customerResult.rows[0];
	if (!customer) {
		throw new SalesToolError(
			`Customer "${input.customer_id}" was not found for this company. Check the customer ID and try again.`,
		);
	}

	const orderDate = input.order_date ?? new Date().toISOString().slice(0, 10);
	const orderId = newOrderId();

	await client.query(INSERT_ORDER_SQL, [
		orgId,
		orderId,
		customer.customer_id,
		orderDate,
	]);

	for (const item of input.items) {
		const inserted = await client.query<{ product_id: string }>(
			INSERT_ORDER_ITEM_SQL,
			[orgId, orderId, item.product_id, item.quantity],
		);
		if (!inserted.rowCount) {
			throw new SalesToolError(
				`Product "${item.product_id}" was not found for this company. Check the product ID and try again.`,
			);
		}
	}

	const itemsResult = await client.query<{
		product_id: string;
		product_name: string;
		quantity: number;
		unit_price: string;
	}>(GET_ORDER_ITEMS_SQL, [orgId, orderId]);

	const items: CreatedOrderItem[] = itemsResult.rows.map((row) => {
		const unitPrice = roundMoney(Number(row.unit_price));
		return {
			product_id: row.product_id,
			product_name: row.product_name,
			quantity: row.quantity,
			unit_price: unitPrice,
			line_total: roundMoney(unitPrice * row.quantity),
		};
	});

	return {
		order_id: orderId,
		customer_id: customer.customer_id,
		customer_name: customer.name,
		order_date: orderDate,
		items,
		item_count: items.length,
		total_quantity: items.reduce((sum, item) => sum + item.quantity, 0),
		total: roundMoney(
			items.reduce((sum, item) => sum + item.line_total, 0),
		),
	};
}

// The static tenant-scope check imports this registry so every SQL statement
// that touches a business table is checked for an org_id predicate. Keep it
// in sync with the query constants above.
export function businessSqlStatements(): Array<{ name: string; sql: string }> {
	const statements: Array<{ name: string; sql: string }> = [];
	for (const [question, sql] of Object.entries(NORMALIZED_QUERIES)) {
		statements.push({ name: `normalized.${question}`, sql });
	}
	for (const [question, sql] of Object.entries(FLAT_QUERIES)) {
		statements.push({ name: `flat.${question}`, sql });
	}
	statements.push(
		{ name: "compare_designs.stats", sql: DESIGN_STATS_SQL },
		{ name: "list_orders", sql: LIST_ORDERS_SQL },
		{ name: "create_order.find_customer", sql: FIND_CUSTOMER_SQL },
		{ name: "create_order.insert_order", sql: INSERT_ORDER_SQL },
		{ name: "create_order.insert_order_item", sql: INSERT_ORDER_ITEM_SQL },
		{ name: "create_order.get_order_items", sql: GET_ORDER_ITEMS_SQL },
	);
	return statements;
}

export type SchemaColumn = {
	name: string;
	dataType: string;
	nullable: boolean;
	defaultValue: string | null;
};

export type SchemaTable = {
	schema: string;
	name: string;
	columns: SchemaColumn[];
	primaryKey: string[];
	uniqueConstraints: string[][];
	foreignKeys: Array<{
		columns: string[];
		referencesTable: string;
		referencesColumns: string[];
	}>;
};

const DESCRIBED_TABLES = [
	"public.customers",
	"public.categories",
	"public.products",
	"public.orders",
	"public.order_items",
	"staging.flat_sales",
];

// Turn the metadata into readable text for the model. MCP clients such as
// Claude and ChatGPT show content[].text to the model, while structuredContent
// is not guaranteed to reach it, so every column and key must be in this text.
export function formatSchema(tables: SchemaTable[]): string {
	const lines: string[] = [
		`The sales schema has ${tables.length} tables. This is PostgreSQL schema metadata only; it contains no customer or order rows.`,
	];

	for (const table of tables) {
		lines.push("", `${table.schema}.${table.name}:`, "  Columns:");
		if (table.columns.length === 0) {
			lines.push("    - none");
		} else {
			for (const column of table.columns) {
				const details = [
					column.dataType,
					column.nullable ? "NULL" : "NOT NULL",
				];
				if (column.defaultValue !== null) {
					details.push(`DEFAULT ${column.defaultValue}`);
				}
				lines.push(`    - ${column.name}: ${details.join(", ")}`);
			}
		}
		const primaryKey =
			table.primaryKey.length > 0
				? `(${table.primaryKey.join(", ")})`
				: "none";
		lines.push(`  Primary key: ${primaryKey}`);
		const uniqueConstraints =
			table.uniqueConstraints.length > 0
				? table.uniqueConstraints
						.map((columns) => `(${columns.join(", ")})`)
						.join(", ")
				: "none";
		lines.push(`  Unique constraints: ${uniqueConstraints}`);
		if (table.foreignKeys.length === 0) {
			lines.push("  Foreign keys: none");
		} else {
			lines.push("  Foreign keys:");
			for (const foreignKey of table.foreignKeys) {
				lines.push(
					`    - (${foreignKey.columns.join(", ")}) -> ${foreignKey.referencesTable} (${foreignKey.referencesColumns.join(", ")})`,
				);
			}
		}
	}

	lines.push(
		"",
		"Relationships (many-to-one: many rows in the first table reference one row in the second):",
	);
	const relationships = tables.flatMap((table) =>
		table.foreignKeys.map(
			(foreignKey) =>
				`- ${table.schema}.${table.name} (${foreignKey.columns.join(", ")}) -> ${foreignKey.referencesTable} (${foreignKey.referencesColumns.join(", ")})`,
		),
	);
	if (relationships.length === 0) {
		lines.push("- none");
	} else {
		lines.push(...relationships);
	}

	const orderItems = tables.find(
		(table) => table.schema === "public" && table.name === "order_items",
	);
	if (orderItems?.columns.some((column) => column.name === "unit_price")) {
		lines.push(
			"",
			"Historical sale price:",
			"- public.order_items.unit_price is a deliberate copy of the price at the time of sale. It is stored on each order line rather than read from public.products.current_price, so a later catalog price change cannot rewrite historical sales totals.",
		);
	}

	return lines.join("\n");
}

export async function describeSchema(client: Queryable): Promise<SchemaTable[]> {
	const columnsResult = await client.query<{
		table_schema: string;
		table_name: string;
		column_name: string;
		data_type: string;
		is_nullable: boolean;
		column_default: string | null;
	}>(
		`
		SELECT
			n.nspname AS table_schema,
			c.relname AS table_name,
			a.attname AS column_name,
			format_type(a.atttypid, a.atttypmod) AS data_type,
			NOT a.attnotnull AS is_nullable,
			pg_get_expr(d.adbin, d.adrelid) AS column_default
		FROM pg_catalog.pg_attribute a
		JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
		JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
		LEFT JOIN pg_catalog.pg_attrdef d
		  ON d.adrelid = a.attrelid AND d.adnum = a.attnum
		WHERE n.nspname IN ('public', 'staging')
		  AND n.nspname || '.' || c.relname = ANY($1::text[])
		  AND c.relkind IN ('r', 'p')
		  AND a.attnum > 0
		  AND NOT a.attisdropped
		ORDER BY n.nspname, c.relname, a.attnum
		`,
		[DESCRIBED_TABLES],
	);

	const constraintsResult = await client.query<{
		table_schema: string;
		table_name: string;
		constraint_type: string;
		constraint_name: string;
		column_name: string;
	}>(
		`
		SELECT tc.table_schema, tc.table_name, tc.constraint_type,
		       tc.constraint_name, kcu.column_name
		FROM information_schema.table_constraints tc
		JOIN information_schema.key_column_usage kcu
		  ON kcu.constraint_schema = tc.constraint_schema
		 AND kcu.constraint_name = tc.constraint_name
		 AND kcu.table_schema = tc.table_schema
		 AND kcu.table_name = tc.table_name
		WHERE tc.table_schema IN ('public', 'staging')
		  AND tc.table_schema || '.' || tc.table_name = ANY($1::text[])
		  AND tc.constraint_type IN ('PRIMARY KEY', 'UNIQUE')
		ORDER BY tc.table_schema, tc.table_name, tc.constraint_name, kcu.ordinal_position
		`,
		[DESCRIBED_TABLES],
	);

	const foreignKeysResult = await client.query<{
		table_schema: string;
		table_name: string;
		constraint_name: string;
		column_name: string;
		ref_table: string;
		ref_column: string;
	}>(
		`
		SELECT tc.table_schema, tc.table_name, tc.constraint_name,
		       kcu.column_name, ccu.table_name AS ref_table,
		       ccu.column_name AS ref_column
		FROM information_schema.table_constraints tc
		JOIN information_schema.key_column_usage kcu
		  ON kcu.constraint_schema = tc.constraint_schema
		 AND kcu.constraint_name = tc.constraint_name
		 AND kcu.table_schema = tc.table_schema
		 AND kcu.table_name = tc.table_name
		JOIN information_schema.referential_constraints rc
		  ON rc.constraint_schema = tc.constraint_schema
		 AND rc.constraint_name = tc.constraint_name
		JOIN information_schema.key_column_usage ccu
		  ON ccu.constraint_schema = rc.unique_constraint_schema
		 AND ccu.constraint_name = rc.unique_constraint_name
		 AND ccu.ordinal_position = kcu.position_in_unique_constraint
		WHERE tc.table_schema IN ('public', 'staging')
		  AND tc.table_schema || '.' || tc.table_name = ANY($1::text[])
		  AND tc.constraint_type = 'FOREIGN KEY'
		ORDER BY tc.table_schema, tc.table_name, tc.constraint_name, kcu.ordinal_position
		`,
		[DESCRIBED_TABLES],
	);

	const tables = new Map<string, SchemaTable>();
	for (const row of columnsResult.rows) {
		const key = `${row.table_schema}.${row.table_name}`;
		let table = tables.get(key);
		if (!table) {
			table = {
				schema: row.table_schema,
				name: row.table_name,
				columns: [],
				primaryKey: [],
				uniqueConstraints: [],
				foreignKeys: [],
			};
			tables.set(key, table);
		}
		table.columns.push({
			name: row.column_name,
			dataType: row.data_type,
			nullable: row.is_nullable,
			defaultValue: row.column_default,
		});
	}

	const pkAndUnique = new Map<
		string,
		{ tableKey: string; type: string; constraint: string; columns: string[] }
	>();
	for (const row of constraintsResult.rows) {
		const id = `${row.table_schema}.${row.table_name}.${row.constraint_name}`;
		let entry = pkAndUnique.get(id);
		if (!entry) {
			entry = {
				tableKey: `${row.table_schema}.${row.table_name}`,
				type: row.constraint_type,
				constraint: row.constraint_name,
				columns: [],
			};
			pkAndUnique.set(id, entry);
		}
		entry.columns.push(row.column_name);
	}
	for (const entry of pkAndUnique.values()) {
		const table = tables.get(entry.tableKey);
		if (!table) continue;
		if (entry.type === "PRIMARY KEY") table.primaryKey = entry.columns;
		else table.uniqueConstraints.push(entry.columns);
	}

	const fkMap = new Map<
		string,
		{ tableKey: string; columns: string[]; refTable: string; refColumns: string[] }
	>();
	for (const row of foreignKeysResult.rows) {
		const id = `${row.table_schema}.${row.table_name}.${row.constraint_name}`;
		let entry = fkMap.get(id);
		if (!entry) {
			entry = {
				tableKey: `${row.table_schema}.${row.table_name}`,
				columns: [],
				refTable: `${row.table_schema}.${row.ref_table}`,
				refColumns: [],
			};
			fkMap.set(id, entry);
		}
		entry.columns.push(row.column_name);
		entry.refColumns.push(row.ref_column);
	}
	for (const entry of fkMap.values()) {
		const table = tables.get(entry.tableKey);
		if (!table) continue;
		table.foreignKeys.push({
			columns: entry.columns,
			referencesTable: entry.refTable,
			referencesColumns: entry.refColumns,
		});
	}

	return [...tables.values()].sort((a, b) =>
		`${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`),
	);
}
