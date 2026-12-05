RC2 PHASE 1 KIT — for the development/review laptop (test only)
================================================================
rc2-check.mjs           security and setup checks over HTTP against a LOCAL test
                        server (refuses any other address and any installation
                        that is not fresh). Node.js built-ins only.
roles-setup.sql         creates the migration user (pharmacy_owner), the runtime
                        user (pharmacy_app) and a NEW EMPTY test database, on the
                        temporary test server only (refuses other ports, names
                        without "test", existing databases or roles).
roles-after-migrate.sql removes the runtime user's access to the migration history.
roles-check.sql         proves the runtime user can use data but cannot change the
                        structure, the migration history or the audit log.
The steps are sent one at a time. Nothing here touches existing projects, .env
files, databases or services.
