# Applications

[Project](../README.md) · [Development setup](../docs/development/README.md) · [Packages](../packages/README.md)

| App       | Audience and entry point                                              | Guide                                |
| --------- | --------------------------------------------------------------------- | ------------------------------------ |
| `web`     | Candidates and hiring teams; web sessions, loaders, actions           | [Web app](web/README.md)             |
| `backend` | AI clients and service integrations; HTTP/MCP and worker processes    | [Backend](backend/README.md)         |
| `docs`    | Market operators, developers and participants                         | [Documentation site](docs/README.md) |
| `web-e2e` | Contributors; real-browser journeys, visual regression, accessibility | [Browser testing](web-e2e/README.md) |

The web app calls shared domain operations in `@matchwire/db` directly from
server code. It is not a client-side wrapper over the backend's REST API.
The backend exposes the same domain to agents over authenticated MCP and a
small REST surface. Its worker is a separate process using the same backend
image and the same database.

Use `just dev` at the repository root to start the development processes
together. Package-level `dev` commands are useful when working on one app,
but require its workspace dependencies to be built and its configuration to be
provided. See each app's guide before running it alone.
