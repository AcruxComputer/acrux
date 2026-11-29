# Restore the node and keeper together

The checkpoint contains the complete node store and PostgreSQL data directory. The database includes the relayer journal, saved proofs and pending payments. Treat both archives as confidential. Keep the release image digests, private configuration and signer recovery material in the operator's existing restricted stores. Record the node height, state root, bridge cursors, paid sequence and buyback carry for each checkpoint.

## Capture

Use an approved maintenance window or a fenced recovery replica. Quiesce inbound submissions according to the operator's maintenance procedure, stop the API and keeper, then gracefully stop the node and PostgreSQL. Keep writers stopped throughout the copy. For a high-availability deployment use coordinated storage snapshots or a replica with a separately validated checkpoint procedure.

Run the following with Python 3.11 or later on the Docker host. Supply a new destination on encrypted storage and the actual volume names. The tool checks that both volumes exist and are idle. It writes the integrity manifest after both archives finish.

```sh
python3 checkpoint.py save "$CHECKPOINT_DIR" --node acrux-net --postgres acrux-pg
```

Transfer the directory into the operator's authenticated, encrypted off-host backup repository. Record the repository snapshot identifier, UTC completion time and the latest recoverable finalized height. Verify the remote snapshot by retrieving it through a separate recovery credential. Set a recurring cadence and alert deadline consistent with the operator's agreed recovery point. Keep a checkpoint before an upgrade.

## Recover

Retrieve the complete directory from the off-host repository into an isolated recovery host. Verify its provenance using the backup repository. Use a locally installed image with tar, and the same PostgreSQL major version and application image digests that created the data. Run:

```sh
python3 checkpoint.py restore "$CHECKPOINT_DIR"
```

The command verifies both digests and restores new, uniquely named Docker volumes. It prints their names. Start PostgreSQL with its restored volume on an isolated network. Validate the node store with the matching release and a disconnected recovery configuration. Compare the saved checkpoint, withdrawal and saved-proof cursors, journal signatures, recipient payouts and buyback carry against the recorded observations. Reconcile any in-flight transactions against finalized receipts before enabling a keeper signer. Fence the old writers before accepting writes on the recovered host. Record the elapsed time and recovered slot.

The v1 drill restored the node store and PostgreSQL 17 into new volumes in 17.93 seconds. The recovered node retained two finalized payments and the recipient's 20,000 lamports. All 15 migration checksums matched. An independently retrieved production backup and old-writer fencing remain operator acceptance steps. The workspace records this drill in `audit-v1/recovery.json` and the earlier candidate's state-hash comparison in `verification/host-recovery.json`.

