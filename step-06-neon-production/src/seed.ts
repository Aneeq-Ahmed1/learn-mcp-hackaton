import { Client } from "pg";
import { setTransactionTenant } from "./db.ts";

// The company that owns the sample data inserted by the migrations. The seed
// script copies its rows into a learner's own company.
export const DEMO_ORG_ID = "demo-company";

export type SeedCounts = {
	flatSales: number;
	customers: number;
	categories: number;
	products: number;
	orders: number;
	orderItems: number;
};

type CategorySeedRow = {
	category_id: string;
	name: string;
};

type CustomerSeedRow = {
	customer_id: string;
	name: string;
	email: string;
	city: string;
};

type ProductSeedRow = {
	product_id: string;
	category_id: string;
	name: string;
	current_price: string;
};

type OrderSeedRow = {
	order_id: string;
	customer_id: string;
	order_date: string;
};

type OrderItemSeedRow = {
	order_id: string;
	product_id: string;
	quantity: number;
	unit_price: string;
};

type FlatSaleSeedRow = {
	order_id: string;
	order_date: string;
	customer_name: string;
	customer_email: string;
	customer_city: string;
	product_name: string;
	category_name: string;
	product_price: string;
	quantity: number;
};

async function connect(connectionString: string): Promise<Client> {
	const client = new Client({ connectionString });
	client.on("error", (error) => {
		const code = (error as unknown as { code?: unknown }).code;
		console.error(
			`Postgres client error (${typeof code === "string" ? code : "unknown"}).`,
		);
	});
	await client.connect();
	return client;
}

// Copies the demo company's flat staging rows and normalized tables into
// `orgId`. Running it again replaces that company's copy, so it is safe to
// re-run after changing the sample data.
//
// Every business table has FORCE ROW LEVEL SECURITY, which applies the
// policies to the table owner too. This transaction switches the tenant
// context from the demo company (to read the source rows) to the target
// company (to replace and insert its rows), transaction-locally, so the copy
// stays atomic and the owner can never see or write without a company set.
export async function seedCompany(
	connectionString: string,
	orgId: string,
): Promise<SeedCounts> {
	const trimmedOrgId = orgId.trim();
	if (trimmedOrgId.length === 0) {
		throw new Error("The org ID must not be empty.");
	}
	if (trimmedOrgId === DEMO_ORG_ID) {
		throw new Error(
			"Refusing to seed the demo company into itself. Pass your own company's org ID.",
		);
	}
	if (trimmedOrgId.length > 200) {
		throw new Error("The org ID is too long.");
	}

	const client = await connect(connectionString);
	try {
		await client.query("BEGIN");

		// 1. Read the demo company's rows with the demo company set.
		await setTransactionTenant(client, DEMO_ORG_ID);
		const demo = await client.query<{ count: string }>(
			"SELECT COUNT(*)::text AS count FROM public.customers WHERE org_id = $1",
			[DEMO_ORG_ID],
		);
		if (Number(demo.rows[0]?.count ?? 0) === 0) {
			throw new Error(
				"The demo company data is missing. Apply the migrations first with `npm run migrate`.",
			);
		}

		const categories = await client.query<CategorySeedRow>(
			`SELECT category_id, name
			 FROM public.categories
			 WHERE org_id = $1
			 ORDER BY category_id`,
			[DEMO_ORG_ID],
		);
		const customers = await client.query<CustomerSeedRow>(
			`SELECT customer_id, name, email, city
			 FROM public.customers
			 WHERE org_id = $1
			 ORDER BY customer_id`,
			[DEMO_ORG_ID],
		);
		const products = await client.query<ProductSeedRow>(
			`SELECT product_id, category_id, name, current_price
			 FROM public.products
			 WHERE org_id = $1
			 ORDER BY product_id`,
			[DEMO_ORG_ID],
		);
		const orders = await client.query<OrderSeedRow>(
			`SELECT order_id, customer_id, order_date::text AS order_date
			 FROM public.orders
			 WHERE org_id = $1
			 ORDER BY order_id`,
			[DEMO_ORG_ID],
		);
		const orderItems = await client.query<OrderItemSeedRow>(
			`SELECT order_id, product_id, quantity, unit_price
			 FROM public.order_items
			 WHERE org_id = $1
			 ORDER BY order_id, product_id`,
			[DEMO_ORG_ID],
		);
		const flatSales = await client.query<FlatSaleSeedRow>(
			`SELECT order_id, order_date::text AS order_date, customer_name,
			        customer_email, customer_city, product_name, category_name,
			        product_price, quantity
			 FROM staging.flat_sales
			 WHERE org_id = $1
			 ORDER BY order_id, product_name`,
			[DEMO_ORG_ID],
		);

		// 2. Switch to the target company for deletes, inserts and counts.
		await setTransactionTenant(client, trimmedOrgId);

		// Replace any previous copy for this company, child tables first so the
		// composite foreign keys (which include org_id) stay valid.
		await client.query("DELETE FROM public.order_items WHERE org_id = $1", [
			trimmedOrgId,
		]);
		await client.query("DELETE FROM public.orders WHERE org_id = $1", [
			trimmedOrgId,
		]);
		await client.query("DELETE FROM public.products WHERE org_id = $1", [
			trimmedOrgId,
		]);
		await client.query("DELETE FROM public.categories WHERE org_id = $1", [
			trimmedOrgId,
		]);
		await client.query("DELETE FROM public.customers WHERE org_id = $1", [
			trimmedOrgId,
		]);
		await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [
			trimmedOrgId,
		]);

		for (const row of categories.rows) {
			await client.query(
				`INSERT INTO public.categories (org_id, category_id, name)
				 VALUES ($1, $2, $3)`,
				[trimmedOrgId, row.category_id, row.name],
			);
		}
		for (const row of customers.rows) {
			await client.query(
				`INSERT INTO public.customers (org_id, customer_id, name, email, city)
				 VALUES ($1, $2, $3, $4, $5)`,
				[trimmedOrgId, row.customer_id, row.name, row.email, row.city],
			);
		}
		for (const row of products.rows) {
			await client.query(
				`INSERT INTO public.products
				   (org_id, product_id, category_id, name, current_price)
				 VALUES ($1, $2, $3, $4, $5)`,
				[
					trimmedOrgId,
					row.product_id,
					row.category_id,
					row.name,
					row.current_price,
				],
			);
		}
		for (const row of orders.rows) {
			await client.query(
				`INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
				 VALUES ($1, $2, $3, $4)`,
				[trimmedOrgId, row.order_id, row.customer_id, row.order_date],
			);
		}
		for (const row of orderItems.rows) {
			await client.query(
				`INSERT INTO public.order_items
				   (org_id, order_id, product_id, quantity, unit_price)
				 VALUES ($1, $2, $3, $4, $5)`,
				[
					trimmedOrgId,
					row.order_id,
					row.product_id,
					row.quantity,
					row.unit_price,
				],
			);
		}
		for (const row of flatSales.rows) {
			await client.query(
				`INSERT INTO staging.flat_sales (
				   org_id, order_id, order_date, customer_name, customer_email,
				   customer_city, product_name, category_name, product_price, quantity
				 )
				 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
				[
					trimmedOrgId,
					row.order_id,
					row.order_date,
					row.customer_name,
					row.customer_email,
					row.customer_city,
					row.product_name,
					row.category_name,
					row.product_price,
					row.quantity,
				],
			);
		}

		const count = async (table: string): Promise<number> => {
			const result = await client.query<{ count: string }>(
				`SELECT COUNT(*)::text AS count FROM ${table} WHERE org_id = $1`,
				[trimmedOrgId],
			);
			return Number(result.rows[0]?.count ?? 0);
		};
		const counts: SeedCounts = {
			flatSales: await count("staging.flat_sales"),
			customers: await count("public.customers"),
			categories: await count("public.categories"),
			products: await count("public.products"),
			orders: await count("public.orders"),
			orderItems: await count("public.order_items"),
		};

		await client.query("COMMIT");
		return counts;
	} catch (error) {
		await client.query("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		await client.end().catch(() => undefined);
	}
}
