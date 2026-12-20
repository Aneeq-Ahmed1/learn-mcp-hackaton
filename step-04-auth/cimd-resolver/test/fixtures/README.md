# Test-only TLS fixtures

These certificates and private keys exist only for `cimd-resolver/test/node.spec.ts`.
They were generated locally with OpenSSL for the fake hostnames `metadata.test` and
`wrong.test`, are trusted only inside that test process via
`tls.setDefaultCACertificates`, and are not used by the Worker, the resolver service or
any deployment. Do not reuse them anywhere else.
