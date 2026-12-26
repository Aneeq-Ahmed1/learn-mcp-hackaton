// Vite replaces a `?raw` import with the file's text, so tests can read a
// migration or fixture without needing a filesystem (Workers have none).
declare module "*.sql?raw" {
	const content: string;
	export default content;
}

declare module "*.ts?raw" {
	const content: string;
	export default content;
}
