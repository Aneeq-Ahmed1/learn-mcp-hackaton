import { Client } from "pg";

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
		const demo = await client.query<{ count: string }>(
			"SELECT COUNT(*)::text AS count FROM public.customers WHERE org_id = $1",
			[DEMO_ORG_ID],
		);
		if (Number(demo.rows[0]?.count ?? 0) === 0) {
			throw new Error(
				"The demo company data is missing. Apply the migrations first with `npm run migrate`.",
			);
		}

		await client.query("BEGIN");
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

		await client.query(
			`INSERT INTO public.categories (org_id, category_id, name)
			 SELECT $1, category_id, name
			 FROM public.categories
			 WHERE org_id = $2`,
			[trimmedOrgId, DEMO_ORG_ID],
		);
		await client.query(
			`INSERT INTO public.customers (org_id, customer_id, name, email, city)
			 SELECT $1, customer_id, name, email, city
			 FROM public.customers
			 WHERE org_id = $2`,
			[trimmedOrgId, DEMO_ORG_ID],
		);
		await client.query(
			`INSERT INTO public.products (org_id, product_id, category_id, name, current_price)
			 SELECT $1, product_id, category_id, name, current_price
			 FROM public.products
			 WHERE org_id = $2`,
			[trimmedOrgId, DEMO_ORG_ID],
		);
		await client.query(
			`INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
			 SELECT $1, order_id, customer_id, order_date
			 FROM public.orders
			 WHERE org_id = $2`,
			[trimmedOrgId, DEMO_ORG_ID],
		);
		await client.query(
			`INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
			 SELECT $1, order_id, product_id, quantity, unit_price
			 FROM public.order_items
			 WHERE org_id = $2`,
			[trimmedOrgId, DEMO_ORG_ID],
		);
		await client.query(
			`INSERT INTO staging.flat_sales (
			   org_id, order_id, order_date, customer_name, customer_email,
			   customer_city, product_name, category_name, product_price, quantity
			 )
			 SELECT $1, order_id, order_date, customer_name, customer_email,
			        customer_city, product_name, category_name, product_price, quantity
			 FROM staging.flat_sales
			 WHERE org_id = $2`,
			[trimmedOrgId, DEMO_ORG_ID],
		);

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
