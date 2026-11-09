# One-time local delivery setup

This command prepares the durable delivery register for an existing installation. It preserves its owner ID, chats and database protection. It does not install a delivery runtime or grant remote access.

Stop the app and its background host. From a local interactive terminal, run:

```text
pi-kit work-delivery-setup --profile <absolute existing profile path>
```

Use the installation's actual profile folder. There is no default profile, environment-only selection, unattended approval, reset or repair flag. A missing profile or owner is refused; establish the ordinary installation first. The installed CLI runs the bundled setup entry without starting or stopping the host. In a built checkout, the equivalent entry is `node dist/apps/backend/work-delivery-setup.js --profile <absolute existing profile path>`.

Check the displayed canonical profile and existing owner. Type the exact first-use statement only if that owner has never used this durable delivery register. Existing legacy chats do not disqualify a profile. This statement is an initial trust assumption, not proof that historical delivery state never existed. Setup refuses surviving operational rows, enrollment records or witness-family files. A lost or rolled-back profile must not be represented as first use.

Encrypted profiles require their original key from the selected existing credential store or the existing `PI_KIT_DB_KEY` recovery mechanism. Setup only reads the selected existing entry. It never migrates a legacy credential, creates an unattended copy, generates or saves a replacement key, changes protection, or prints the key. A missing selected entry, unsupported existing-only read, wrong key or denied/cancelled/locked lookup stops setup without trying another store. If the selected entry or unattended copy is missing, provide the original recovery key locally; setup does not create that entry. Ordinary application credential migration remains unchanged.

After successful setup, restart the app or background host. Repeating setup refuses the existing enrollment. The normal application never enrolls automatically.

An interruption after admission can leave the new durable capability unavailable. Existing legacy work remains usable. Keep all surviving files and records: setup cannot resume, overwrite or repair that state. A reviewed recovery procedure is outside this command. Loss or rollback of all enrollment evidence, whole-host rollback, malicious local rewriting and storage that does not honor synchronization remain outside the continuity guarantee.
