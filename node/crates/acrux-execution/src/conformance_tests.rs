use super::*;
use solana_sdk::{
    compute_budget::ComputeBudgetInstruction as Budget,
    instruction::Instruction,
    signature::{Keypair, Signer},
    system_instruction,
    transaction::Transaction,
};

fn bank(payer: &Keypair, balance: u64, proposer: Pubkey) -> SvmExecutor {
    let mut bank = SvmExecutor::new([(payer.pubkey().to_string(), balance)], &[]).unwrap();
    bank.set_proposers(&[(1, proposer.to_string())]).unwrap();
    bank
}

fn signed(
    bank: &SvmExecutor,
    payer: &Keypair,
    instructions: &[Instruction],
) -> VersionedTransaction {
    Transaction::new_signed_with_payer(
        instructions,
        Some(&payer.pubkey()),
        &[payer],
        bank.latest_blockhash().parse().unwrap(),
    )
    .into()
}

fn item(bank: &SvmExecutor, tx: &VersionedTransaction, slot: u64) -> ExecutionItem {
    ExecutionItem {
        transaction: bank
            .validate_transaction(&bincode::serialize(tx).unwrap(), slot)
            .unwrap(),
        source_proposers: vec![1],
    }
}

fn priced(bank: &SvmExecutor, payer: &Keypair, price: u64, slot: u64) -> ExecutionItem {
    item(
        bank,
        &signed(
            bank,
            payer,
            &[
                Budget::set_compute_unit_limit(20_000),
                Budget::set_compute_unit_price(price),
            ],
        ),
        slot,
    )
}

#[test]
fn budget_and_quote_switch_at_their_respective_slots() {
    let payer = Keypair::new();
    let mut bank = bank(&payer, 5_000_000, Pubkey::new_unique());
    bank.set_conformance_from(8);
    let mut trailing = Budget::set_compute_unit_price(1_000_000);
    trailing.data.extend([0xaa, 0xbb]);
    for (ixs, limit, price, old_priority) in [
        (
            vec![Budget::set_compute_unit_price(1_000_000)],
            3_000,
            1_000_000,
            0,
        ),
        (
            vec![
                Budget::set_compute_unit_limit(2_000_000),
                Budget::set_compute_unit_price(1_000_000),
            ],
            1_400_000,
            1_000_000,
            2_000_000,
        ),
        (vec![trailing], 3_000, 1_000_000, 0),
    ] {
        let tx = signed(&bank, &payer, &ixs);
        let bytes = bincode::serialize(&tx).unwrap();
        assert!(bank.check_transaction(&bytes, 7).is_err());
        let validated = bank.check_transaction(&bytes, 8).unwrap();
        assert_eq!(validated.header.compute_limit, limit);
        assert_eq!(validated.header.priority_fee_per_cu, price.to_string());
        let original = bank.checkpoint();
        assert_eq!(
            bank.fee_for_message(&tx.message, 2).unwrap(),
            Some(7_000 + old_priority)
        );
        bank.execute_slot(8, vec![]).unwrap();
        let landed = bank.execute_slot(9, vec![item(&bank, &tx, 8)]).unwrap();
        let result = &landed.results[0];
        assert!(result.success, "{result:?}");
        assert_eq!(result.priority_fee, limit);
        assert_eq!(
            bank.fee_for_message(&tx.message, 2).unwrap(),
            Some(2_000 + result.base_fee + result.priority_fee)
        );
        bank.restore(original).unwrap();
    }
}

#[test]
fn invalid_agave_budgets_fail_admission_and_quote_without_fees() {
    let payer = Keypair::new();
    let mut bank = bank(&payer, 5_000_000, Pubkey::new_unique());
    bank.set_conformance_from(8);
    bank.execute_slot(8, vec![]).unwrap();
    let balance = bank.balance(&payer.pubkey().to_string()).unwrap();
    for invalid in [
        vec![Budget::request_heap_frame(32_768); 2],
        vec![Budget::request_heap_frame(32_769)],
        vec![Budget::request_heap_frame(31 * 1024)],
        vec![Budget::request_heap_frame(257 * 1024)],
        vec![Budget::set_loaded_accounts_data_size_limit(32_768); 2],
        vec![Budget::set_loaded_accounts_data_size_limit(0)],
    ] {
        let mut ixs = vec![
            Budget::set_compute_unit_limit(20_000),
            Budget::set_compute_unit_price(100),
        ];
        ixs.extend(invalid);
        let tx = signed(&bank, &payer, &ixs);
        assert!(bank
            .validate_transaction(&bincode::serialize(&tx).unwrap(), 8)
            .is_err());
        assert!(bank.fee_for_message(&tx.message, 0).is_err());
        // A copy with the old admission header can still arrive after activation.
        let delayed = item(&bank, &tx, 7);
        let id = delayed.transaction.header.id.clone();
        let slot = bank.execute_slot(9, vec![delayed]).unwrap();
        assert_eq!(slot.exclusion(&id, true), Some("invalid"));
        assert_eq!(slot.results.len(), 1);
        let result = &slot.results[0];
        assert!(!result.success);
        assert_eq!((result.base_fee, result.priority_fee), (0, 0));
        assert_eq!(bank.balance(&payer.pubkey().to_string()).unwrap(), balance);
    }
    // Agave clamps a positive loaded-data limit above its maximum.
    let tx = signed(
        &bank,
        &payer,
        &[Budget::set_loaded_accounts_data_size_limit(u32::MAX)],
    );
    assert_eq!(item(&bank, &tx, 8).transaction.header.compute_limit, 3_000);
}

#[test]
fn pre_activation_replay_keeps_capacity_charges_and_state_hash() {
    let payer = Keypair::new();
    let proposer = Pubkey::new_unique();
    let mut legacy = bank(&payer, 2_000_000, proposer);
    let mut gated = bank(&payer, 2_000_000, proposer);
    gated.set_conformance_from(8);
    let first = priced(&legacy, &payer, 1_000_000, 7);
    let second = priced(&legacy, &payer, 500_000, 7);
    let mut hashes = Vec::new();
    for bank in [&mut legacy, &mut gated] {
        bank.set_track_capacity(20_000).unwrap();
        let slot = bank
            .execute_slot(7, vec![second.clone(), first.clone()])
            .unwrap();
        assert_eq!(
            slot.schedule.selected_ids,
            [first.transaction.header.id.clone()]
        );
        assert!(slot.schedule.fee_rejected_ids.is_empty());
        assert!(!serde_json::to_value(&slot.schedule)
            .unwrap()
            .as_object()
            .unwrap()
            .contains_key("feeRejectedIds"));
        assert_eq!(
            slot.exclusion(&second.transaction.header.id, false),
            Some("capacity")
        );
        assert_eq!(
            bank.balance(&payer.pubkey().to_string()).unwrap(),
            2_000_000 - 35_000
        );
        hashes.push(slot.state_hash);
    }
    assert_eq!(hashes[0], hashes[1]);
}

#[test]
fn a_delayed_transfer_uses_the_execution_slots_builtin_limit() {
    let payer = Keypair::new();
    let receiver = Pubkey::new_unique();
    let mut bank = bank(&payer, 5_000_000, Pubkey::new_unique());
    bank.set_conformance_from(8);
    let tx = signed(
        &bank,
        &payer,
        &[
            Budget::set_compute_unit_price(1_000_000),
            system_instruction::transfer(&payer.pubkey(), &receiver, 1_000_000),
        ],
    );
    let delayed = item(&bank, &tx, 7);
    assert_eq!(delayed.transaction.header.compute_limit, 200_000);
    let slot = bank.execute_slot(8, vec![delayed]).unwrap();
    assert_eq!(slot.schedule.placements[0].length_cu, 6_000);
    assert!(slot.results[0].success);
    assert_eq!(slot.results[0].priority_fee, 6_000);
}

#[test]
fn one_lamport_short_can_retry_the_same_signed_bytes_after_funding() {
    let payer = Keypair::new();
    let address = payer.pubkey().to_string();
    let proposer = Pubkey::new_unique();
    let opening = RESERVE_LAMPORTS + 25_000 - 1;
    let mut bank = bank(&payer, opening, proposer);
    bank.set_conformance_from(1);
    let tx = priced(&bank, &payer, 1_000_000, 1);
    let id = &tx.transaction.header.id;
    let rejected = bank.execute_slot(1, vec![tx.clone()]).unwrap();
    assert_eq!(rejected.schedule.fee_rejected_ids, [id.clone()]);
    assert_eq!(rejected.schedule.rejected_ids, [id.clone()]);
    assert_eq!(rejected.exclusion(id, true), Some("fee"));
    let result = &rejected.results[0];
    assert!(!result.success && result.error.is_some());
    assert_eq!(
        result.rpc_error,
        Some(serde_json::json!("InsufficientFundsForFee"))
    );
    assert_eq!((result.base_fee, result.priority_fee), (0, 0));
    assert_eq!(bank.balance(&address).unwrap(), opening);
    assert_eq!(bank.balance(&proposer.to_string()).unwrap(), 0);
    assert!(!bank.is_executed(id));
    bank.fund(&address, 1).unwrap();
    let landed = bank.execute_slot(2, vec![tx.clone()]).unwrap();
    assert!(landed.results[0].success);
    assert_eq!(landed.results[0].before.lamports[0], opening + 1);
    assert_eq!(bank.balance(&address).unwrap(), RESERVE_LAMPORTS);
    assert_eq!(bank.balance(&proposer.to_string()).unwrap(), 22_500);
    assert!(bank.is_executed(id));
}

#[test]
fn a_full_track_defers_both_fees_until_next_slot() {
    let payer = Keypair::new();
    let address = payer.pubkey().to_string();
    let mut bank = bank(&payer, 2_000_000, Pubkey::new_unique());
    bank.set_conformance_from(0);
    bank.set_track_capacity(20_000).unwrap();
    let first = priced(&bank, &payer, 1_000_000, 0);
    let second = priced(&bank, &payer, 500_000, 0);
    let id = &second.transaction.header.id;
    let full = bank.execute_slot(0, vec![second.clone(), first]).unwrap();
    assert!(full.schedule.fee_rejected_ids.is_empty());
    assert_eq!(full.exclusion(id, true), Some("capacity"));
    assert_eq!(full.schedule.rejected_ids, [id.clone()]);
    assert_eq!(full.results.len(), 1);
    assert!(full.results[0].success);
    assert!(!bank.is_executed(id));
    assert_eq!(bank.balance(&address).unwrap(), 1_975_000);
    let next = bank.execute_slot(1, vec![second]).unwrap();
    assert!(next.results[0].success);
    assert_eq!(
        (next.results[0].base_fee, next.results[0].priority_fee),
        (5_000, 10_000)
    );
    assert_eq!(bank.balance(&address).unwrap(), 1_960_000);
}

#[test]
fn later_candidates_see_the_first_placements_combined_debit() {
    let payer = Keypair::new();
    let mut bank = bank(&payer, RESERVE_LAMPORTS + 25_000, Pubkey::new_unique());
    bank.set_conformance_from(0);
    let first = priced(&bank, &payer, 1_000_000, 0);
    let second = priced(&bank, &payer, 500_000, 0);
    let id = second.transaction.header.id.clone();
    let slot = bank.execute_slot(0, vec![second, first]).unwrap();
    assert_eq!(slot.schedule.fee_rejected_ids, [id.clone()]);
    assert_eq!(slot.results.len(), 2);
    let rejected = slot.results.iter().find(|r| r.id == id).unwrap();
    assert_eq!(
        rejected.rpc_error,
        Some(serde_json::json!("InsufficientFundsForFee"))
    );
    assert_eq!((rejected.base_fee, rejected.priority_fee), (0, 0));
    assert!(slot
        .results
        .iter()
        .any(|r| r.success && (r.base_fee, r.priority_fee) == (5_000, 20_000)));
    assert_eq!(
        bank.balance(&payer.pubkey().to_string()).unwrap(),
        RESERVE_LAMPORTS
    );
}

#[test]
fn expired_copies_keep_the_blockhash_error_and_only_legacy_hands_them_back() {
    let payer = Keypair::new();
    for active in [false, true] {
        let mut bank = bank(&payer, 2_000_000, Pubkey::new_unique());
        if active {
            bank.set_conformance_from(0);
        }
        let tx = priced(&bank, &payer, 1_000_000, 0);
        let id = tx.transaction.header.id.clone();
        bank.execute_slot(BLOCKHASH_AGE_SLOTS + 1, vec![]).unwrap();
        let slot = bank
            .execute_slot(BLOCKHASH_AGE_SLOTS + 2, vec![tx])
            .unwrap();
        assert_eq!(slot.results.len(), 1);
        assert_eq!(
            slot.results[0].rpc_error,
            Some(serde_json::json!("BlockhashNotFound"))
        );
        assert_eq!(
            slot.exclusion(&id, active),
            Some(if active { "fee" } else { "capacity" })
        );
        assert_eq!(
            bank.balance(&payer.pubkey().to_string()).unwrap(),
            2_000_000
        );
    }
}

#[test]
fn all_three_precompiles_match_litesvm_fees_on_success_and_program_failure() {
    let payer = Keypair::new();
    let address = payer.pubkey().to_string();
    let proposer = Pubkey::new_unique();
    let opening = 5_000_000;
    let mut bank = bank(&payer, opening, proposer);
    bank.set_conformance_from(1);
    // Valid secp signatures for "acrux". The k1 offsets reference instruction zero.
    let precompile = |id, data| Instruction {
        program_id: id,
        accounts: vec![],
        data: hex::decode(data).unwrap(),
    };
    let k1 = precompile(solana_sdk::secp256k1_program::id(), "012000000c000061000500007e5f4552091a69125d5dfcb7b8c2659029395bdfe2604f23357ae2f81977426953914ef8bd6331226598bc657e5aa54fa4f43ce6133a7db97bdd6c6e73e70cb603215035b2796e76c3e6674ff68f7720fb6668ac006163727578");
    let r1 = precompile(SECP256R1_PROGRAM, "01003100ffff1000ffff71000500ffff036b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c2960dd2701f8a01d192938e86129cd0a392210f89a2eee1b5a93dfb0265779c7d1e2b51221c68815ef604b57d41c4368b69a81543af3b78ff65f1fd11ed6bc0145d6163727578");
    let ed = solana_sdk::ed25519_instruction::new_ed25519_instruction_with_signature(
        b"acrux",
        &payer.sign_message(b"acrux").as_ref().try_into().unwrap(),
        &payer.pubkey().to_bytes(),
    );
    let mut ixs = vec![k1, ed, r1];
    let tx = signed(&bank, &payer, &ixs);
    assert_eq!(item(&bank, &tx, 0).transaction.signature_count, 1);
    assert_eq!(bank.fee_for_message(&tx.message, 0).unwrap(), Some(5_000));
    bank.execute_slot(1, vec![]).unwrap();
    for (slot, success) in [(2, true), (3, false)] {
        if !success {
            ixs.push(system_instruction::transfer(
                &payer.pubkey(),
                &Pubkey::new_unique(),
                u64::MAX,
            ));
        }
        let tx = signed(&bank, &payer, &ixs);
        let item = item(&bank, &tx, slot);
        assert_eq!(item.transaction.signature_count, 4);
        let before = bank.balance(&address).unwrap();
        let mut reference = SvmExecutor::new([(address.clone(), before)], &[]).unwrap();
        let reference_result = reference.svm.send_transaction(tx.clone());
        assert_eq!(reference_result.is_ok(), success, "{reference_result:?}");
        let reference_fee = before - reference.balance(&address).unwrap();
        assert_eq!(reference_fee, 20_000);
        assert_eq!(
            bank.fee_for_message(&tx.message, 0).unwrap(),
            Some(reference_fee)
        );
        let result = bank
            .execute_slot(slot, vec![item])
            .unwrap()
            .results
            .remove(0);
        assert_eq!(result.success, success, "{result:?}");
        assert_eq!(result.base_fee, reference_fee);
        assert_eq!(
            result.before.lamports[0] - result.after.lamports[0],
            reference_fee
        );
        assert_eq!(before - bank.balance(&address).unwrap(), reference_fee);
    }
}

#[test]
fn overflowing_fee_amounts_are_rejected_before_any_debit() {
    let payer = Keypair::new();
    let mut bank = bank(&payer, 5_000_000, Pubkey::new_unique());
    bank.set_conformance_from(0);
    for (limit, price, signatures, base) in [
        (1_400_000, u64::MAX, 0, 5_000),
        (20_000, 1_000_000, 0, u64::MAX),
        (20_000, 0, 1, u64::MAX),
    ] {
        bank.set_fees(Fees {
            base_fee_per_signature: base,
            ..Fees::default()
        })
        .unwrap();
        let mut ixs = vec![
            Budget::set_compute_unit_limit(limit),
            Budget::set_compute_unit_price(price),
        ];
        if signatures > 0 {
            ixs.push(Instruction {
                program_id: solana_sdk::ed25519_program::id(),
                accounts: vec![],
                data: vec![signatures],
            });
        }
        let tx = signed(&bank, &payer, &ixs);
        assert!(bank.fee_for_message(&tx.message, 0).is_err());
        let result = bank.execute_slot(0, vec![item(&bank, &tx, 0)]).unwrap();
        assert_eq!(result.schedule.fee_rejected_ids.len(), 1);
        assert_eq!(
            result.results[0].rpc_error,
            Some(serde_json::json!("InsufficientFundsForFee"))
        );
        assert_eq!(
            bank.balance(&payer.pubkey().to_string()).unwrap(),
            5_000_000
        );
    }
}

#[test]
fn a_settlement_error_restores_payer_and_recipient_balances() {
    let payer = Keypair::new();
    let proposer = Pubkey::new_unique();
    let mut bank = bank(&payer, 2_000_000, proposer);
    bank.set_conformance_from(0);
    bank.fund(&proposer.to_string(), u64::MAX - 20_000).unwrap();
    let tx = priced(&bank, &payer, 1_000_000, 0);
    let id = tx.transaction.header.id.clone();
    assert!(bank
        .execute_slot(0, vec![tx])
        .unwrap_err()
        .to_string()
        .contains("Balance overflow"));
    assert_eq!(
        bank.balance(&payer.pubkey().to_string()).unwrap(),
        2_000_000
    );
    assert_eq!(
        bank.balance(&proposer.to_string()).unwrap(),
        u64::MAX - 20_000
    );
    assert!(!bank.is_executed(&id));
}

#[test]
fn pre_activation_base_fee_rejection_keeps_the_legacy_priority_debit() {
    let payer = Keypair::new();
    let opening = RESERVE_LAMPORTS + 24_999;
    let proposer = Pubkey::new_unique();
    let mut bank = bank(&payer, opening, proposer);
    bank.set_conformance_from(8);
    let tx = priced(&bank, &payer, 1_000_000, 7);
    let id = tx.transaction.header.id.clone();
    let slot = bank.execute_slot(7, vec![tx]).unwrap();
    assert!(slot.schedule.fee_rejected_ids.is_empty());
    assert_eq!(slot.schedule.selected_ids, [id.clone()]);
    assert_eq!(
        (slot.results[0].base_fee, slot.results[0].priority_fee),
        (0, 20_000)
    );
    assert_eq!(
        bank.balance(&payer.pubkey().to_string()).unwrap(),
        opening - 20_000
    );
    assert!(bank.is_executed(&id));
}

#[test]
fn slot_hashes_are_gated_bounded_and_restored_for_followers() {
    let mut bank = SvmExecutor::new([], &[]).unwrap();
    bank.set_conformance_from(520);
    let initial = bank.svm.get_sysvar::<SlotHashes>();
    for slot in 0..520 {
        bank.advance_blockhash(slot);
    }
    bank.set_slot_clock(519).unwrap();
    assert_eq!(bank.svm.get_sysvar::<SlotHashes>(), initial);
    let before = bank.checkpoint();
    bank.execute_slot(520, vec![]).unwrap();
    let live = bank.svm.get_sysvar::<SlotHashes>();
    assert_eq!(live.len(), MAX_ENTRIES);
    assert_eq!(live.first().unwrap().0, 519);
    assert!(live.windows(2).all(|pair| pair[0].0 > pair[1].0));
    assert!(live
        .iter()
        .all(|(slot, hash)| bank.blockhash_slot(hash) == Some(*slot)));
    let hash = bank.state_hash();
    let snapshot = bank.snapshot(&bank.checkpoint());
    let mut follower = SvmExecutor::new([], &[]).unwrap();
    follower.set_conformance_from(520);
    follower.load(snapshot).unwrap();
    assert_eq!(follower.svm.get_sysvar::<SlotHashes>(), live);
    assert_eq!(follower.state_hash(), hash);
    bank.restore(before).unwrap();
    assert_eq!(bank.svm.get_sysvar::<SlotHashes>(), initial);
    assert_eq!(bank.execute_slot(520, vec![]).unwrap().state_hash, hash);
    assert_eq!(
        bank.execute_slot(521, vec![]).unwrap().state_hash,
        follower.execute_slot(521, vec![]).unwrap().state_hash
    );
}

#[test]
fn v0_table_lifecycle_resolves_locks_and_executes_loaded_transfer() {
    use solana_sdk::address_lookup_table::{instruction as alt, AddressLookupTableAccount};
    let payer = Keypair::new();
    let recipient = Pubkey::new_unique();
    let mut bank = bank(&payer, 50_000_000, Pubkey::new_unique());
    bank.set_conformance_from(4);
    bank.execute_slot(3, vec![]).unwrap();
    let (create, key) = alt::create_lookup_table(payer.pubkey(), payer.pubkey(), 3);
    let transfer = system_instruction::transfer(&payer.pubkey(), &recipient, 1_000_000);
    let table = AddressLookupTableAccount {
        key,
        addresses: vec![recipient],
    };
    let tx = VersionedTransaction::try_new(
        VersionedMessage::V0(
            solana_sdk::message::v0::Message::try_compile(
                &payer.pubkey(),
                &[transfer],
                &[table],
                bank.latest_blockhash().parse().unwrap(),
            )
            .unwrap(),
        ),
        &[&payer],
    )
    .unwrap();
    let bytes = bincode::serialize(&tx).unwrap();
    assert!(bank
        .check_transaction(&bytes, 3)
        .unwrap_err()
        .to_string()
        .contains("not configured"));
    assert!(bank
        .check_transaction(&bytes, 4)
        .unwrap_err()
        .to_string()
        .contains("not found"));
    let create_tx = signed(&bank, &payer, &[create]);
    let created = bank
        .execute_slot(4, vec![item(&bank, &create_tx, 4)])
        .unwrap();
    assert!(created.results[0].success, "{:?}", created.results[0]);
    let extend =
        alt::extend_lookup_table(key, payer.pubkey(), Some(payer.pubkey()), vec![recipient]);
    let extend_tx = signed(&bank, &payer, &[extend]);
    let extended = bank
        .execute_slot(5, vec![item(&bank, &extend_tx, 5)])
        .unwrap();
    assert!(extended.results[0].success, "{:?}", extended.results[0]);
    assert!(
        bank.check_transaction(&bytes, 5).is_err(),
        "new indexes are cold in their extension slot"
    );
    bank.execute_slot(6, vec![]).unwrap();
    let VersionedMessage::V0(mut invalid_index) = tx.message.clone() else {
        unreachable!()
    };
    invalid_index.address_table_lookups[0]
        .readonly_indexes
        .push(12);
    let invalid_index =
        VersionedTransaction::try_new(VersionedMessage::V0(invalid_index), &[&payer]).unwrap();
    assert!(bank
        .validate_transaction(&bincode::serialize(&invalid_index).unwrap(), 6)
        .is_err());
    let admitted = item(&bank, &tx, 6);
    assert!(admitted
        .transaction
        .header
        .writable_accounts
        .contains(&recipient.to_string()));
    let other = Keypair::new();
    bank.fund(&other.pubkey().to_string(), 10_000_000).unwrap();
    let static_tx = signed(
        &bank,
        &other,
        &[system_instruction::transfer(
            &other.pubkey(),
            &recipient,
            1_000_000,
        )],
    );
    let checkpoint = bank.checkpoint();
    let conflicts = bank
        .execute_slot(7, vec![admitted.clone(), item(&bank, &static_tx, 6)])
        .unwrap();
    let placements = &conflicts.schedule.placements;
    assert_eq!(placements.len(), 2);
    assert!(placements[1].start_cu >= placements[0].start_cu + placements[0].length_cu);
    bank.restore(checkpoint.clone()).unwrap();
    let landed = bank.execute_slot(7, vec![admitted.clone()]).unwrap();
    assert!(landed.results[0].success, "{:?}", landed.results[0]);
    assert_eq!(
        landed.results[0].before.loaded_addresses.writable,
        [recipient]
    );
    assert_eq!(landed.results[0].after.lamports.last(), Some(&1_000_000));
    assert_eq!(bank.balance(&recipient.to_string()).unwrap(), 1_000_000);
    bank.restore(checkpoint).unwrap();
    assert_eq!(
        bank.execute_slot(7, vec![admitted]).unwrap().state_hash,
        landed.state_hash
    );
    let mut account = bank.svm.get_account(&key).unwrap();
    let original = account.clone();
    account.owner = system_program::id();
    bank.put(key, account).unwrap();
    assert!(bank
        .check_transaction(&bytes, 7)
        .unwrap_err()
        .to_string()
        .contains("Invalid owner"));
    let mut malformed = original.clone();
    malformed.data.truncate(3);
    bank.put(key, malformed).unwrap();
    assert!(bank
        .check_transaction(&bytes, 7)
        .unwrap_err()
        .to_string()
        .contains("Invalid data"));
    let mut deactivated = original;
    // LookupTableMeta's deactivation slot follows the four-byte ProgramState discriminator.
    deactivated.data[4..12].copy_from_slice(&1u64.to_le_bytes());
    bank.put(key, deactivated).unwrap();
    assert!(bank
        .check_transaction(&bytes, 7)
        .unwrap_err()
        .to_string()
        .contains("Inactive"));
}

#[test]
fn durable_nonce_survives_recent_hash_expiry_and_is_consumed_once() {
    let payer = Keypair::new();
    let nonce = Keypair::new();
    let receiver = Pubkey::new_unique();
    let mut bank = bank(&payer, 50_000_000, Pubkey::new_unique());
    bank.set_conformance_from(2);
    let initial_hash: Hash = bank.latest_blockhash().parse().unwrap();
    let create: VersionedTransaction = Transaction::new_signed_with_payer(
        &system_instruction::create_nonce_account(
            &payer.pubkey(),
            &nonce.pubkey(),
            &payer.pubkey(),
            bank.rent_exempt_minimum(NonceState::size()),
        ),
        Some(&payer.pubkey()),
        &[&payer, &nonce],
        initial_hash,
    )
    .into();
    assert!(
        bank.execute_slot(1, vec![item(&bank, &create, 1)])
            .unwrap()
            .results[0]
            .success
    );
    let stored_nonce = |bank: &SvmExecutor| {
        let state: NonceVersions =
            bincode::deserialize(&bank.svm.get_account(&nonce.pubkey()).unwrap().data).unwrap();
        match state.state() {
            NonceState::Initialized(data) => data.blockhash(),
            _ => panic!("uninitialized nonce"),
        }
    };
    let old = stored_nonce(&bank);
    let sign = |amount| {
        VersionedTransaction::from(Transaction::new_signed_with_payer(
            &[
                system_instruction::advance_nonce_account(&nonce.pubkey(), &payer.pubkey()),
                system_instruction::transfer(&payer.pubkey(), &receiver, amount),
            ],
            Some(&payer.pubkey()),
            &[&payer],
            old,
        ))
    };
    let tx = sign(1_000_000);
    let bytes = bincode::serialize(&tx).unwrap();
    assert!(!bank.blockhash_valid(&bytes));
    assert!(bank.validate_transaction(&bytes, 1).is_err());
    assert_eq!(bank.fee_for_message(&tx.message, 0).unwrap(), None);
    assert!(bank.simulate(&bytes, true, false).unwrap().err.is_some());
    let slot = BLOCKHASH_AGE_SLOTS + 3;
    bank.execute_slot(slot, vec![]).unwrap();
    assert_eq!(bank.blockhash_slot(&initial_hash), None);
    assert_eq!(bank.blockhash_slot(&old), None);
    assert!(bank.blockhash_valid(&bytes));
    let other = Keypair::new();
    let wrong_authority: VersionedTransaction = Transaction::new_signed_with_payer(
        &[system_instruction::advance_nonce_account(
            &nonce.pubkey(),
            &other.pubkey(),
        )],
        Some(&other.pubkey()),
        &[&other],
        old,
    )
    .into();
    assert!(!bank.blockhash_valid(&bincode::serialize(&wrong_authority).unwrap()));
    assert!(bank.validate_transaction(&bytes, slot).is_ok());
    assert_eq!(bank.fee_for_message(&tx.message, 0).unwrap(), Some(5_000));
    assert!(bank.simulate(&bytes, true, false).unwrap().err.is_none());
    assert_eq!(stored_nonce(&bank), old);
    let checkpoint = bank.checkpoint();
    let result = bank
        .execute_slot(slot + 1, vec![item(&bank, &tx, slot)])
        .unwrap();
    assert!(result.results[0].success, "{:?}", result.results[0]);
    assert_eq!(bank.balance(&receiver.to_string()).unwrap(), 1_000_000);
    assert_ne!(stored_nonce(&bank), old);
    assert!(!bank.blockhash_valid(&bytes));
    assert!(bank.validate_transaction(&bytes, slot + 1).is_err());
    assert_eq!(bank.fee_for_message(&tx.message, 0).unwrap(), None);
    assert!(bank.simulate(&bytes, true, false).unwrap().err.is_some());
    bank.restore(checkpoint.clone()).unwrap();
    let competing = sign(1_000_001);
    let raced = bank
        .execute_slot(
            slot + 1,
            vec![item(&bank, &tx, slot), item(&bank, &competing, slot)],
        )
        .unwrap();
    assert_eq!(raced.schedule.selected_ids.len(), 1);
    assert!(raced
        .results
        .iter()
        .any(|r| r.rpc_error == Some(serde_json::json!("BlockhashNotFound")) && r.base_fee == 0));
    bank.restore(checkpoint).unwrap();
    let failing = sign(u64::MAX);
    let failed = bank
        .execute_slot(slot + 1, vec![item(&bank, &failing, slot)])
        .unwrap();
    assert!(!failed.results[0].success);
    assert_eq!(bank.balance(&receiver.to_string()).unwrap(), 0);
    assert!(
        !bank.blockhash_valid(&bytes),
        "a landed instruction failure also consumes the nonce"
    );
}

fn native_fee_bank(payer: &Keypair, proposer: Pubkey) -> (SvmExecutor, Pubkey) {
    let mut bank = bank(payer, 100_000_000, proposer);
    let bridge = Pubkey::new_unique();
    let mint = Pubkey::new_unique();
    bank.set_bridge(bridge);
    bank.set_native_cutover(NativeCutover { slot: 4, solana_mint: mint, lamports_per_base_unit: 1000 });
    bank.set_fee_burn_config(FeeBurnConfig { from_slot: 8, epoch_slots: 8 });
    bank.set_credits(vec![
        BridgeCredit { sequence: 0, solana_mint: mint.to_string(), decimals: 6, recipient: payer.pubkey().to_string(), amount: 10_000 },
        BridgeCredit { sequence: 1, solana_mint: mint.to_string(), decimals: 6, recipient: proposer.to_string(), amount: 2_000 },
    ]);
    for slot in [3, 4, 8] { bank.execute_slot(slot, vec![]).unwrap(); }
    (bank, bridge)
}

#[test]
fn priority_burn_keeps_pre_activation_hash_and_adds_ten_units_at_epoch_close() {
    let payer = Keypair::new();
    let proposer = Pubkey::new_unique().to_string();
    let (mut bank, bridge) = native_fee_bank(&payer, proposer.parse().unwrap());
    let initial = bank.checkpoint();
    let before = bank.balance(&proposer).unwrap();
    let bid = priced(&bank, &payer, 1_000_000, 15);
    let baseline = bank.execute_slot(15, vec![bid.clone()]).unwrap();
    let marker = bridge_fee_burn(&bridge);
    let baseline_bytes = bank.svm.get_account(&marker).unwrap().data;
    let baseline_outbox = bank.fee_burn(3).unwrap().unwrap();
    assert_eq!(baseline_outbox.amount, 2);

    bank.restore(initial).unwrap();
    bank.set_priority_burn_from(16);
    let replay = bank.execute_slot(15, vec![bid]).unwrap();
    assert!(replay.results[0].success);
    assert_eq!((replay.results[0].base_fee_burned, replay.results[0].priority_fee_burned), (2500, 0));
    assert_eq!(bank.balance(&proposer).unwrap() - before, 20_000 + 2500);
    assert_eq!(replay.state_hash, baseline.state_hash);
    assert_eq!(bank.svm.get_account(&marker).unwrap().data, baseline_bytes);
    assert_eq!(bank.fee_burn(3).unwrap().unwrap(), baseline_outbox);

    let before = bank.balance(&proposer).unwrap();
    // The RPC returns a stable recent hash across these slots. Use a distinct signed bid.
    let post_activation = signed(&bank, &payer, &[
        Budget::set_compute_unit_price(1_000_000), Budget::set_compute_unit_limit(20_000),
    ]);
    let bid = item(&bank, &post_activation, 16);
    let result = bank.execute_slot(16, vec![bid]).unwrap().results.remove(0);
    assert!(result.success);
    assert_eq!((result.priority_fee, result.priority_fee_burned, result.base_fee_burned), (20_000, 10_000, 2500));
    assert_eq!(bank.balance(&proposer).unwrap() - before, 10_000 + 2500);
    let state = bank.fee_burn_state().unwrap().unwrap();
    assert_eq!((state.raw_burned_lamports, state.epoch_burned_lamports), (15_000, 12_500));
    bank.execute_slot(23, vec![]).unwrap();
    // 500 carried lamports plus 2,500 from the base fee give 3 units. The bid adds 10.
    assert_eq!(bank.fee_burn_at(&bank.checkpoint(), 5).unwrap().unwrap().amount, 13);
    assert_eq!(bank.svm.get_account(&marker).unwrap().data.len(), 72);

    let failed = signed(&bank, &payer, &[
        Budget::set_compute_unit_limit(20_000), Budget::set_compute_unit_price(1_000_000),
        system_instruction::transfer(&payer.pubkey(), &proposer.parse().unwrap(), u64::MAX),
    ]);
    let result = bank.execute_slot(24, vec![item(&bank, &failed, 24)]).unwrap().results.remove(0);
    assert!(!result.success);
    assert_eq!((result.base_fee_burned, result.priority_fee_burned), (2500, 10_000));
    assert_eq!(bank.fee_burn_state().unwrap().unwrap().raw_burned_lamports, 27_500);
}

#[test]
fn unbacked_combined_burn_rejects_before_placement_with_or_without_conformance() {
    let payer = Keypair::new();
    let proposer = Pubkey::new_unique();
    for conformance in [false, true] {
        let (mut bank, bridge) = native_fee_bank(&payer, proposer);
        bank.set_priority_burn_from(8);
        if conformance { bank.set_conformance_from(8); }
        let gate_key = bridge_native(&bridge);
        let mut gate = bank.svm.get_account(&gate_key).unwrap();
        gate.data[48..56].copy_from_slice(&12_499u64.to_le_bytes());
        bank.put(gate_key, gate).unwrap();
        let owner = payer.pubkey().to_string();
        let recipient = proposer.to_string();
        let before = (bank.balance(&owner).unwrap(), bank.balance(&recipient).unwrap());
        let bid = priced(&bank, &payer, 1_000_000, 9);
        let id = bid.transaction.header.id.clone();
        let executed = bank.execute_slot(9, vec![bid]).unwrap();
        let result = &executed.results[0];
        assert_eq!(executed.schedule.fee_rejected_ids, vec![id]);
        assert!(executed.schedule.selected_ids.is_empty());
        assert_eq!(result.rpc_error, Some(serde_json::json!("InsufficientFundsForFee")));
        assert_eq!((result.priority_fee, result.base_fee, result.priority_fee_burned, result.base_fee_burned), (0, 0, 0, 0));
        assert_eq!(before, (bank.balance(&owner).unwrap(), bank.balance(&recipient).unwrap()));
        assert_eq!(bank.fee_burn_state().unwrap().unwrap().raw_burned_lamports, 0);
    }
}

#[test]
fn legacy_fee_config_defaults_priority_burn_and_validates_basis_points() {
    let mut config = serde_json::to_value(Fees::default()).unwrap();
    config.as_object_mut().unwrap().remove("priorityBurnBps").unwrap();
    let fees: Fees = serde_json::from_value(config).unwrap();
    assert_eq!(fees.priority_burn_bps, 5000);
    let mut bank = SvmExecutor::new([], &[]).unwrap();
    assert!(bank.set_fees(Fees { priority_burn_bps: 10_001, ..fees }).is_err());
    assert_eq!(burn_share(3, 5000), 1);
}
