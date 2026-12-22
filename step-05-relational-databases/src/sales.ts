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
	}>(
		`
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
		`,
		[orgId],
	);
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
