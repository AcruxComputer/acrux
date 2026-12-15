//! Solana's view of executed transactions, kept by validator 0 for the gateway: each transaction by
//! its signature, and the signatures that touched each address, newest last, for as long as the
//! store keeps slots.
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use solana_sdk::transaction::VersionedTransaction;
use std::collections::{BTreeMap, VecDeque};


/// Signatures kept per address; Solana's own `getSignaturesForAddress` pages at 1,000.
const PER_ADDRESS: usize = 1_000;

#[derive(Clone, Serialize, Deserialize)]
pub struct Executed {
    pub id: String,
    pub slot: u64,
    /// Unix seconds when validator 0 executed the slot: Solana's `blockTime`.
    pub time: i64,
    pub bytes: Vec<u8>,
    pub fee: u64,
    pub err: Option<String>,
    #[serde(skip)]
    pub metadata: RpcMetadata,
    pub logs: Vec<String>,
    pub units: u64,
    /// Lamports of the message's account keys before and after, fees included.
    pub pre_balances: Vec<u64>,
    pub post_balances: Vec<u64>,
    pub pre_tokens: Vec<TokenBalance>,
    pub post_tokens: Vec<TokenBalance>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct RpcMetadata {
    #[serde(default)]
    pub loaded_addresses: solana_sdk::message::v0::LoadedAddresses,
    pub error: Option<Value>,
    pub inner_instructions: Option<Value>,
}

impl Executed {
    pub fn rpc_error(&self) -> Value {
        self.metadata.error.clone().unwrap_or_else(|| self.err.as_ref().map_or(Value::Null, |reason| json!({"AcruxError":reason})))
    }
}

pub fn record_error(tx: &Value) -> Value {
    if tx["result"] == "success" { Value::Null }
    else if !tx["rpcError"].is_null() { tx["rpcError"].clone() }
    else { json!({"AcruxError": tx["failure"].as_str().unwrap_or("Execution failed")}) }
}

pub fn record_finalized(tx: &Value) -> bool {
    tx["state"] == "finalized" || (tx["state"] == "failed" && !tx["finalization"].is_null())
}

/// A token account among a transaction's keys, as Solana's pre and post token balances list it.
#[derive(Clone, Serialize, Deserialize)]
pub struct TokenBalance {
    pub index: u8,
    pub mint: String,
    pub owner: String,
    pub program: String,
    pub amount: u64,
    pub decimals: u8,
}

impl TokenBalance {
    /// A token account's balance; `decimals` reads the mint's.
    pub fn read(index: u8, account: &solana_sdk::account::Account, decimals: impl Fn(&str) -> Option<u8>) -> Option<Self> {
        let data = &account.data;
        if !is_token_account(&account.owner.to_string(), data) {
            return None;
        }
        let mint = pubkey(&data[0..32]);
        Some(Self { index, decimals: decimals(&mint)?, mint, owner: pubkey(&data[32..64]), program: account.owner.to_string(), amount: u64_at(data, 64) })
    }

    fn json(&self) -> Value {
        json!({"accountIndex": self.index, "mint": self.mint, "owner": self.owner, "programId": self.program, "uiTokenAmount": token_amount(self.amount, self.decimals)})
    }
}

#[derive(Default)]
pub struct SolanaIndex {
    transactions: BTreeMap<String, Executed>,
    by_slot: VecDeque<(u64, String)>,
    by_address: BTreeMap<String, VecDeque<(u64, String)>>,
}

/// Unix seconds now.
pub fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64)
}

impl SolanaIndex {
    /// Remove provisional execution when its certified lane inputs change.
    pub fn rollback_from(&mut self, from: u64) -> Vec<(String, Executed)> {
        let mut removed = Vec::new();
        while self.by_slot.back().is_some_and(|(slot, _)| *slot >= from) {
            let (_, signature) = self.by_slot.pop_back().unwrap();
            if let Some(executed) = self.transactions.remove(&signature) {
                removed.push((signature, executed));
            }
        }
        self.by_address.retain(|_, list| {
            list.retain(|(slot, _)| *slot < from);
            !list.is_empty()
        });
        removed
    }

    pub fn record(&mut self, signature: String, executed: Executed) {
        let Ok(tx) = bincode::deserialize::<VersionedTransaction>(&executed.bytes) else { return };
        let retry = self.transactions.get(&signature)
            .is_some_and(|prior| prior.metadata.error == Some(json!("InsufficientFundsForFee")));
        if retry {
            self.by_slot.retain(|(_, sig)| sig != &signature);
        }
        let loaded = &executed.metadata.loaded_addresses;
        for key in tx.message.static_account_keys().iter().chain(&loaded.writable).chain(&loaded.readonly) {
            let list = self.by_address.entry(key.to_string()).or_default();
            if retry { list.retain(|(_, sig)| sig != &signature); }
            list.push_back((executed.slot, signature.clone()));
            if list.len() > PER_ADDRESS {
                list.pop_front();
            }
        }
        self.by_slot.push_back((executed.slot, signature.clone()));
        self.transactions.insert(signature, executed);
    }

    /// Drops what is older than the store keeps.
    pub fn prune(&mut self, below: u64) {
        while self.by_slot.front().is_some_and(|(slot, _)| *slot < below) {
            let (_, signature) = self.by_slot.pop_front().unwrap();
            self.transactions.remove(&signature);
        }
        self.by_address.retain(|_, list| {
            while list.front().is_some_and(|(slot, _)| *slot < below) {
                list.pop_front();
            }
            !list.is_empty()
        });
    }

    pub fn get(&self, signature: &str) -> Option<&Executed> {
        self.transactions.get(signature)
    }

    /// Transactions executed from slot `from` through slot `through`, oldest first.
    pub fn executed_between(&self, from: u64, through: u64) -> Vec<(&str, &Executed)> {
        let mut found = self
            .by_slot
            .iter()
            .rev()
            .skip_while(|(slot, _)| *slot > through)
            .take_while(|(slot, _)| *slot >= from)
            .filter_map(|(slot, signature)| self.transactions.get(signature).filter(|e| e.slot == *slot).map(|e| (signature.as_str(), e)))
            .collect::<Vec<_>>();
        found.reverse();
        found
    }

    /// Newest first, as Solana answers: up to `limit`, starting after `before` and stopping at
    /// `until` when given.
    pub fn signatures_for(&self, address: &str, limit: usize, before: Option<(u64, &str)>, until: Option<(u64, &str)>) -> Vec<(&str, &Executed)> {
        use std::cmp::Reverse;
        let Some(list) = self.by_address.get(address) else { return vec![] };
        let mut rows = Vec::new();
        for (slot, signature) in list {
            let key = (Reverse(*slot), signature.as_str());
            if before.is_some_and(|(s, id)| key <= (Reverse(s), id))
                || until.is_some_and(|(s, id)| key >= (Reverse(s), id)) {
                continue;
            }
            if let Some(executed) = self.transactions.get(signature) {
                rows.push((signature.as_str(), executed));
            }
        }
        rows.sort_unstable_by_key(|(id, tx)| (Reverse(tx.slot), *id));
        rows.dedup_by_key(|(id, _)| *id);
        rows.truncate(limit);
        rows
    }
}

/// `getTransaction`'s answer for one executed transaction, in the encoding asked for.
pub fn transaction_json(executed: &Executed, encoding: &str) -> Value {
    let tx: VersionedTransaction = bincode::deserialize(&executed.bytes).expect("executed bytes decode");
    let version = match &tx.message {
        solana_sdk::message::VersionedMessage::Legacy(_) => json!("legacy"),
        solana_sdk::message::VersionedMessage::V0(_) => json!(0),
    };
    let loaded = &executed.metadata.loaded_addresses;
    let static_keys = tx.message.static_account_keys();
    let keys: Vec<_> = static_keys.iter().chain(&loaded.writable).chain(&loaded.readonly).copied().collect();
    let mut inner = executed.metadata.inner_instructions.clone().unwrap_or(Value::Null);
    if encoding == "jsonParsed" {
        for group in inner.as_array_mut().into_iter().flatten() {
            for ix in group["instructions"].as_array_mut().into_iter().flatten() {
                let Some(index) = ix["programIdIndex"].as_u64().and_then(|n| u8::try_from(n).ok()) else { continue };
                let Ok(accounts) = serde_json::from_value::<Vec<u8>>(ix["accounts"].clone()) else { continue };
                let Some(data) = ix["data"].as_str().and_then(|text| bs58::decode(text).into_vec().ok()) else { continue };
                let height = ix["stackHeight"].clone();
                *ix = parsed_instruction(&keys, &solana_sdk::instruction::CompiledInstruction { program_id_index:index, accounts, data });
                ix["stackHeight"] = height;
            }
        }
    }
    let mut transaction = match encoding {
        "base64" => json!([B64.encode(&executed.bytes), "base64"]),
        "base58" => json!([bs58::encode(&executed.bytes).into_string(), "base58"]),
        "jsonParsed" => {
            json!({
                "signatures": tx.signatures.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
                "message": {
                    "accountKeys": keys.iter().enumerate().map(|(i, k)| json!({
                        "pubkey": k.to_string(),
                        "signer": tx.message.is_signer(i),
                        "writable": if i < static_keys.len() { tx.message.is_maybe_writable(i, None) } else { i < static_keys.len() + loaded.writable.len() },
                        "source": if i < static_keys.len() { "transaction" } else { "lookupTable" },
                    })).collect::<Vec<_>>(),
                    "recentBlockhash": tx.message.recent_blockhash().to_string(),
                    "instructions": tx.message.instructions().iter().map(|ix| parsed_instruction(&keys, ix)).collect::<Vec<_>>(),
                },
            })
        }
        _ => {
            let header = tx.message.header();
            json!({
                "signatures": tx.signatures.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
                "message": {
                    "accountKeys": tx.message.static_account_keys().iter().map(|k| k.to_string()).collect::<Vec<_>>(),
                    "header": {
                        "numRequiredSignatures": header.num_required_signatures,
                        "numReadonlySignedAccounts": header.num_readonly_signed_accounts,
                        "numReadonlyUnsignedAccounts": header.num_readonly_unsigned_accounts,
                    },
                    "recentBlockhash": tx.message.recent_blockhash().to_string(),
                    "instructions": tx.message.instructions().iter().map(|ix| json!({
                        "programIdIndex": ix.program_id_index,
                        "accounts": ix.accounts,
                        "data": bs58::encode(&ix.data).into_string(),
                        "stackHeight": null,
                    })).collect::<Vec<_>>(),
                },
            })
        }
    };
    if transaction.is_object() {
        if let Some(lookups) = tx.message.address_table_lookups() {
            transaction["message"]["addressTableLookups"] = json!(lookups.iter().map(|lookup| json!({
                "accountKey": lookup.account_key.to_string(), "writableIndexes": lookup.writable_indexes,
                "readonlyIndexes": lookup.readonly_indexes,
            })).collect::<Vec<_>>());
        }
    }
    json!({
        "slot": executed.slot,
        "blockTime": executed.time,
        "version": version,
        "transaction": transaction,
        "meta": {
            "err": executed.rpc_error(),
            "status": match &executed.err { None => json!({"Ok": null}), Some(_) => json!({"Err": executed.rpc_error()}) },
            "fee": executed.fee,
            "preBalances": executed.pre_balances,
            "postBalances": executed.post_balances,
            "innerInstructions": inner,
            "logMessages": executed.logs,
            "preTokenBalances": executed.pre_tokens.iter().map(TokenBalance::json).collect::<Vec<_>>(),
            "postTokenBalances": executed.post_tokens.iter().map(TokenBalance::json).collect::<Vec<_>>(),
            "rewards": [],
            "loadedAddresses": {"writable": loaded.writable.iter().map(ToString::to_string).collect::<Vec<_>>(),
                "readonly": loaded.readonly.iter().map(ToString::to_string).collect::<Vec<_>>()},
            "computeUnitsConsumed": executed.units,
        },
    })
}

pub const TOKEN: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
pub const TOKEN_2022: &str = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

fn pubkey(bytes: &[u8]) -> String {
    bs58::encode(bytes).into_string()
}
fn option_key(bytes: &[u8]) -> Value {
    if bytes[..4] == [1, 0, 0, 0] { json!(pubkey(&bytes[4..36])) } else { Value::Null }
}
fn u64_at(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().unwrap())
}

/// A token amount as Solana's `jsonParsed` gives it.
pub fn token_amount(amount: u64, decimals: u8) -> Value {
    let ui = amount as f64 / 10f64.powi(decimals as i32);
    let mut ui_string = format!("{amount:0width$}", width = usize::from(decimals) + 1);
    if decimals != 0 {
        ui_string.insert(ui_string.len() - usize::from(decimals), '.');
        ui_string.truncate(ui_string.trim_end_matches('0').trim_end_matches('.').len());
    }
    json!({"amount": amount.to_string(), "decimals": decimals, "uiAmount": ui, "uiAmountString": ui_string})
}

#[test]
fn token_precision_uses_all_mint_decimals() {
    for decimals in 0..=u8::MAX {
        let one = if decimals == 0 { "1".to_string() } else { format!("0.{}1", "0".repeat(usize::from(decimals) - 1)) };
        assert_eq!(token_amount(1, decimals)["uiAmountString"], one);
        assert_eq!(token_amount(0, decimals)["uiAmountString"], "0");
    }
    assert_eq!(token_amount(u64::MAX, 19)["uiAmountString"], "1.8446744073709551615");
    assert_eq!(token_amount(1_200, 2)["uiAmountString"], "12");
}

#[test]
fn token_views_distinguish_accounts_mints_and_multisigs() {
    let mut holding = vec![0; 165];
    holding[45] = 1; // The holder's public key may contain any byte at this position.
    assert!(parse_token(TOKEN, &holding, |_| Some(6)).is_none());
    holding[108] = 2;
    assert_eq!(parse_token(TOKEN, &holding, |_| Some(6)).unwrap()["parsed"]["info"]["state"], "frozen");
    let holding = solana_sdk::account::Account {
        owner: solana_sdk::system_program::id(), data: holding, ..Default::default()
    };
    assert!(TokenBalance::read(0, &holding, |_| Some(6)).is_none());
    let mut mint = vec![0; 200];
    mint[45] = 1;
    mint[165] = 1; // Token-2022 AccountType::Mint.
    assert_eq!(parse_token(TOKEN_2022, &mint, |_| None).unwrap()["parsed"]["type"], "mint");
    assert!(parse_token(TOKEN, &mint, |_| None).is_none());
    let mut multisig = vec![0; 355];
    multisig[108] = 1;
    assert!(parse_token(TOKEN_2022, &multisig, |_| Some(6)).is_none());
}

// Token-2022 extended state carries AccountType after the 165-byte base region.
// A 355-byte account is always reserved for the multisig layout.
fn token_layout(owner: &str, data: &[u8], base_len: usize, account_type: u8) -> bool {
    matches!(owner, TOKEN | TOKEN_2022) && (data.len() == base_len ||
        (owner == TOKEN_2022 && data.len() != 355 && data.get(165) == Some(&account_type)))
}

pub fn is_token_account(owner: &str, data: &[u8]) -> bool {
    token_layout(owner, data, 165, 2) && matches!(data[108], 1 | 2)
}

pub fn mint_decimals(owner: &str, data: &[u8]) -> Option<u8> {
    (token_layout(owner, data, 82, 1) && data[45] == 1).then(|| data[44])
}

pub enum AccountFilter {
    Size(usize),
    Bytes(usize, Vec<u8>),
    TokenState,
}

impl AccountFilter {
    pub fn parse(filters: &Value) -> anyhow::Result<Vec<Self>> {
        use anyhow::{ensure, Context};
        if filters.is_null() { return Ok(vec![]) }
        let filters = filters.as_array().context("Invalid params: filters must be an array")?;
        ensure!(filters.len() <= 4, "Invalid params: at most four account filters are supported");
        filters.iter().map(|filter| {
            if filter == "tokenAccountState" { return Ok(Self::TokenState) }
            ensure!(filter.as_object().is_some_and(|object| object.len() == 1), "Invalid params: invalid account filter");
            if let Some(size) = filter["dataSize"].as_u64() {
                return Ok(Self::Size(size.try_into()?));
            }
            let cmp = filter.get("memcmp").context("Invalid params: unknown account filter")?;
            let offset = cmp["offset"].as_u64().context("Invalid params: missing memcmp offset")?.try_into()?;
            let bytes = match (&cmp["bytes"], cmp["encoding"].as_str()) {
                (Value::String(text), None | Some("base58")) => bs58::decode(text).into_vec().context("Invalid params: invalid base58 memcmp bytes")?,
                (Value::String(text), Some("base64")) => B64.decode(text).context("Invalid params: invalid base64 memcmp bytes")?,
                (Value::Array(_), None | Some("bytes")) => serde_json::from_value(cmp["bytes"].clone()).context("Invalid params: invalid memcmp byte array")?,
                _ => anyhow::bail!("Invalid params: unsupported memcmp bytes or encoding"),
            };
            ensure!(bytes.len() <= 128, "Invalid params: memcmp accepts up to 128 bytes");
            Ok(Self::Bytes(offset, bytes))
        }).collect()
    }

    pub fn matches(&self, program: &str, data: &[u8]) -> bool {
        match self {
            Self::Size(size) => data.len() == *size,
            Self::Bytes(offset, bytes) => data.get(*offset..).is_some_and(|suffix| suffix.starts_with(bytes)),
            Self::TokenState => is_token_account(program, data),
        }
    }
}

/// SPL Token and Token-2022 account and mint base fields in Solana's jsonParsed shape.
pub fn parse_token(owner: &str, data: &[u8], decimals: impl Fn(&str) -> Option<u8>) -> Option<Value> {
    let program = match owner {
        TOKEN => "spl-token",
        TOKEN_2022 => "spl-token-2022",
        _ => return None,
    };
    let parsed = if is_token_account(owner, data) {
        let mint = pubkey(&data[0..32]);
        let d = decimals(&mint)?;
        let native = data[109..113] == [1, 0, 0, 0];
        let mut info = json!({
            "mint": mint,
            "owner": pubkey(&data[32..64]),
            "tokenAmount": token_amount(u64_at(data, 64), d),
            "state": if data[108] == 2 { "frozen" } else { "initialized" },
            "isNative": native,
        });
        if let Value::String(delegate) = option_key(&data[72..108]) {
            info["delegate"] = json!(delegate);
            info["delegatedAmount"] = token_amount(u64_at(data, 121), d);
        }
        if native {
            info["rentExemptReserve"] = token_amount(u64_at(data, 113), d);
        }
        if let Value::String(close) = option_key(&data[129..165]) {
            info["closeAuthority"] = json!(close);
        }
        json!({"type": "account", "info": info})
    } else if let Some(decimals) = mint_decimals(owner, data) {
        json!({"type": "mint", "info": {
            "mintAuthority": option_key(&data[0..36]),
            "supply": u64_at(data, 36).to_string(),
            "decimals": decimals,
            "isInitialized": true,
            "freezeAuthority": option_key(&data[46..82]),
        }})
    } else {
        return None;
    };
    Some(json!({"program": program, "parsed": parsed, "space": data.len()}))
}

/// One account in the encoding asked for: `base64` (the default), `base58`, or `jsonParsed`, which
/// parses token accounts and mints and gives every other account as base64, as Solana does.
pub fn account_json(account: &solana_sdk::account::Account, encoding: &str, decimals: impl Fn(&str) -> Option<u8>, slice: Option<(usize, usize)>) -> Value {
    let owner = account.owner.to_string();
    let binary = match slice {
        Some((offset, length)) => {
            let start = offset.min(account.data.len());
            &account.data[start..start.saturating_add(length).min(account.data.len())]
        }
        None => account.data.as_slice(),
    };
    let data = match encoding {
        "base58" => json!([bs58::encode(binary).into_string(), "base58"]),
        "jsonParsed" => parse_token(&owner, &account.data, decimals).unwrap_or_else(|| json!([B64.encode(binary), "base64"])),
        _ => json!([B64.encode(binary), "base64"]),
    };
    json!({"lamports": account.lamports, "owner": owner, "data": data, "executable": account.executable, "rentEpoch": u64::MAX, "space": account.data.len()})
}

/// One instruction as Solana's `jsonParsed` gives it: System, SPL Token, Token-2022, the Associated
/// Token Account program and Memo parsed; any other, Compute Budget included as on Solana, with its
/// program, accounts and base58 data.
fn parsed_instruction(keys: &[solana_sdk::pubkey::Pubkey], ix: &solana_sdk::instruction::CompiledInstruction) -> Value {
    let program = keys.get(ix.program_id_index as usize).map(|k| k.to_string()).unwrap_or_default();
    let accounts = ix.accounts.iter().map(|a| keys.get(*a as usize).map(|k| k.to_string()).unwrap_or_default()).collect::<Vec<_>>();
    let parsed = match program.as_str() {
        "11111111111111111111111111111111" => parse_system(&accounts, &ix.data).map(|p| ("system", p)),
        TOKEN => parse_spl_token(&accounts, &ix.data).map(|p| ("spl-token", p)),
        TOKEN_2022 => parse_spl_token(&accounts, &ix.data).map(|p| ("spl-token-2022", p)),
        "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" => parse_associated(&accounts, &ix.data).map(|p| ("spl-associated-token-account", p)),
        "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" | "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo" => {
            std::str::from_utf8(&ix.data).ok().map(|text| ("spl-memo", json!(text)))
        }
        _ => None,
    };
    match parsed {
        Some((name, parsed)) => json!({"program": name, "programId": program, "parsed": parsed, "stackHeight": null}),
        None => json!({"programId": program, "accounts": accounts, "data": bs58::encode(&ix.data).into_string(), "stackHeight": null}),
    }
}

fn kind(name: &str, info: Value) -> Option<Value> {
    Some(json!({"type": name, "info": info}))
}

fn parse_system(a: &[String], data: &[u8]) -> Option<Value> {
    let tag = u32::from_le_bytes(data.get(0..4)?.try_into().ok()?);
    let at = |i: usize| a.get(i).cloned();
    match tag {
        0 => kind("createAccount", json!({"source": at(0)?, "newAccount": at(1)?, "lamports": u64_at(data.get(..12)?, 4), "space": u64_at(data.get(..20)?, 12), "owner": pubkey(data.get(20..52)?)})),
        1 => kind("assign", json!({"account": at(0)?, "owner": pubkey(data.get(4..36)?)})),
        2 => kind("transfer", json!({"source": at(0)?, "destination": at(1)?, "lamports": u64_at(data.get(..12)?, 4)})),
        8 => kind("allocate", json!({"account": at(0)?, "space": u64_at(data.get(..12)?, 4)})),
        _ => None,
    }
}

fn parse_spl_token(a: &[String], data: &[u8]) -> Option<Value> {
    let at = |i: usize| a.get(i).cloned();
    let amount = || data.get(1..9).map(|b| u64::from_le_bytes(b.try_into().unwrap()));
    match *data.first()? {
        0 | 20 => {
            let (mint_authority, freeze) = (pubkey(data.get(2..34)?), data.get(34..67).filter(|f| f[0] == 1).map(|f| pubkey(&f[1..33])));
            let mut info = json!({"mint": at(0)?, "decimals": data[1], "mintAuthority": mint_authority});
            if let Some(freeze) = freeze {
                info["freezeAuthority"] = json!(freeze);
            }
            kind(if data[0] == 0 { "initializeMint" } else { "initializeMint2" }, info)
        }
        1 => kind("initializeAccount", json!({"account": at(0)?, "mint": at(1)?, "owner": at(2)?})),
        18 => kind("initializeAccount3", json!({"account": at(0)?, "mint": at(1)?, "owner": pubkey(data.get(1..33)?)})),
        3 => kind("transfer", json!({"source": at(0)?, "destination": at(1)?, "authority": at(2)?, "amount": amount()?.to_string()})),
        4 => kind("approve", json!({"source": at(0)?, "delegate": at(1)?, "owner": at(2)?, "amount": amount()?.to_string()})),
        7 => kind("mintTo", json!({"mint": at(0)?, "account": at(1)?, "mintAuthority": at(2)?, "amount": amount()?.to_string()})),
        8 => kind("burn", json!({"account": at(0)?, "mint": at(1)?, "authority": at(2)?, "amount": amount()?.to_string()})),
        9 => kind("closeAccount", json!({"account": at(0)?, "destination": at(1)?, "owner": at(2)?})),
        12 => kind("transferChecked", json!({"source": at(0)?, "mint": at(1)?, "destination": at(2)?, "authority": at(3)?, "tokenAmount": token_amount(amount()?, *data.get(9)?)})),
        14 => kind("mintToChecked", json!({"mint": at(0)?, "account": at(1)?, "mintAuthority": at(2)?, "tokenAmount": token_amount(amount()?, *data.get(9)?)})),
        15 => kind("burnChecked", json!({"account": at(0)?, "mint": at(1)?, "authority": at(2)?, "tokenAmount": token_amount(amount()?, *data.get(9)?)})),
        17 => kind("syncNative", json!({"account": at(0)?})),
        _ => None,
    }
}

fn parse_associated(a: &[String], data: &[u8]) -> Option<Value> {
    let name = match data.first() {
        None | Some(0) => "create",
        Some(1) => "createIdempotent",
        _ => return None,
    };
    let at = |i: usize| a.get(i).cloned();
    kind(name, json!({"source": at(0)?, "account": at(1)?, "wallet": at(2)?, "mint": at(3)?, "systemProgram": at(4)?, "tokenProgram": at(5)?}))
}
