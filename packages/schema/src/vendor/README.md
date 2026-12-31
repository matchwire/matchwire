# Vendored boundary schemas

The [MIT licence](./jsonresume-schema-1.2.1-MIT.txt) applies only to
`jsonresume-schema-1.2.1.json`. This fixture is a copy of `schema.json` from
[`@jsonresume/schema@1.2.1`](https://www.npmjs.com/package/@jsonresume/schema)
(JSON Schema draft-07, `additionalProperties: true`).

Only the tests for `toJsonResume` use this fixture to validate the output.
To refresh the fixture, take `schema.json` from the npm package. The project's
`v1.0.0` Git tag predates the published schema.
