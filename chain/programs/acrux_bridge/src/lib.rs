//! The Acrux bridge on Solana. A deposit locks SPL tokens (SPL Token or Token-2022) in the bridge's
//! vault for their mint and writes a deposit record that Acrux's validators read once it is
//! finalized: the Acrux address to credit, the mint and the amount the vault received. Every
//! deposit takes the next sequence number, so a record is credited on Acrux exactly once.
//!
//! It also holds a light client of Acrux: the validator set with its stakes for each Acrux epoch,
//! and the cblocks posted to it. A cblock is certified once validators holding 60% of the stake
//! signed its Finalize vote, or 80% its Notar vote (a fast finalization); Solana's ed25519
//! precompile checks their signatures over the bincode `Vote` in the same transaction. Every
//! cblock carries the next epoch's validator set in its outbox, so any certified cblock of an epoch
//! hands the light client on.
//!
//! The same program runs on Acrux at the same address, where `withdraw` burns a bridged token and
//! records the withdrawal; Acrux writes it into its cblock's outbox, and `release` on Solana pays it
//! out of the vault once that cblock is certified, once per withdrawal.
use anchor_lang::prelude::*;
use anchor_lang::solana_program::{bpf_loader_upgradeable::{self, UpgradeableLoaderState}, program::invoke_signed, hash::hashv, sysvar::instructions as ix_sysvar};
use anchor_spl::associated_token::get_associated_token_address_with_program_id;
use anchor_spl::token_interface::{burn as token_burn, transfer_checked, Burn, Mint, TokenAccount, TokenInterface, TransferChecked};

declare_id!("EDm6HxGArNEgGfWRZwvj42f4euc9oPQWVUwUbkK3PEe5");

#[program]
pub mod acrux_bridge {
    use super::*;

    /// Only the program's upgrade authority can initialize the bridge. The first validator epoch
    /// and the chain tag are fixed here before the one permitted validator-set seed.
    pub fn initialize(ctx: Context<Initialize>, epoch_slots: u64, first_epoch: u64, chain_id: [u8; 32]) -> Result<()> {
        require!(epoch_slots > 0 && epoch_slots % 4 == 0, BridgeError::BadEpoch);
        require!(chain_id != [0; 32], BridgeError::BadChainId);
        ctx.accounts.bridge.set_inner(Bridge {
            deposits: 0, bump: ctx.bumps.bridge, authority: ctx.accounts.payer.key(), epoch_slots,
            first_epoch, seeded: false, chain_id,
        });
        Ok(())
    }

    /// The authority explicitly admits a mint before its tokens can be deposited.
    pub fn allow_mint(ctx: Context<AllowMint>) -> Result<()> {
        ctx.accounts.allowed.set_inner(AllowedMint { mint: ctx.accounts.mint.key() });
        Ok(())
    }

    pub fn set_ceiling(ctx: Context<SetCeiling>, max_amount: u64) -> Result<()> {
        ctx.accounts.ceiling.set_inner(MintCeiling { mint: ctx.accounts.mint.key(), max_amount });
        Ok(())
    }

    /// Fixes the mint whose vault backs native ACRUX fee burns. Only the bridge authority can
    /// initialize this account, once; later certificates cannot be applied to another mint.
    pub fn init_fee_burn_config(ctx: Context<InitFeeBurnConfig>) -> Result<()> {
        ctx.accounts.config.set_inner(FeeBurnConfig { mint: ctx.accounts.mint.key() });
        Ok(())
    }

    /// Locks `amount` of the depositor's tokens in the mint's vault and records the deposit for
    /// `recipient` on Acrux. The record holds what the vault received, after any Token-2022
    /// transfer fee.
    pub fn deposit(ctx: Context<Deposit>, amount: u64, recipient: Pubkey) -> Result<()> {
        require!(amount > 0, BridgeError::ZeroAmount);
        let before = ctx.accounts.vault.amount;
        transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.source.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.depositor.to_account_info(),
                },
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;
        ctx.accounts.vault.reload()?;
        if let Some(max_amount) = mint_ceiling(&ctx.accounts.ceiling, &ctx.accounts.mint.key())? {
            require!(ctx.accounts.vault.amount <= max_amount, BridgeError::CeilingExceeded);
        }
        let received = ctx.accounts.vault.amount - before;
        require!(received > 0, BridgeError::ZeroAmount);

        let bridge = &mut ctx.accounts.bridge;
        let sequence = bridge.deposits;
        bridge.deposits += 1;
        let slot = Clock::get()?.slot;
        ctx.accounts.record.set_inner(DepositRecord {
            sequence,
            depositor: ctx.accounts.depositor.key(),
            recipient,
            mint: ctx.accounts.mint.key(),
            amount: received,
            slot,
            bump: ctx.bumps.record,
        });
        emit_cpi!(Deposited { sequence, depositor: ctx.accounts.depositor.key(), recipient, mint: ctx.accounts.mint.key(), amount: received, slot });
        Ok(())
    }

    /// Seeds the light client: Acrux's validators and stakes for `epoch`, in Acrux's validator order.
    pub fn init_validator_set(ctx: Context<InitValidatorSet>, epoch: u64, validators: Vec<Validator>) -> Result<()> {
        require!(!ctx.accounts.bridge.seeded && epoch == ctx.accounts.bridge.first_epoch, BridgeError::AlreadySeeded);
        let total = validated_stake(&validators)?;
        ctx.accounts.set.set_inner(ValidatorSet { epoch, total, validators, payer: ctx.accounts.authority.key() });
        ctx.accounts.bridge.seeded = true;
        Ok(())
    }

    /// Posts a cblock to be certified, at `["cblock", hash]`. The hash is recomputed here from the
    /// preimage, which starts with the cblock's slot, and the outbox root, so the root is bound to
    /// the hash the validators sign.
    pub fn post_cblock(ctx: Context<PostCblock>, hash: [u8; 32], outbox_root: [u8; 32], preimage: Vec<u8>) -> Result<()> {
        require!(hashv(&[&preimage, &outbox_root]).to_bytes() == hash, BridgeError::BadPreimage);
        let slot = u64::from_le_bytes(preimage.get(..8).ok_or(BridgeError::BadPreimage)?.try_into().unwrap());
        let epoch = slot.checked_mul(4).ok_or(BridgeError::BadPreimage)? / ctx.accounts.bridge.epoch_slots;
        ctx.accounts.cblock.set_inner(Cblock { slot, epoch, hash, outbox_root, notar: [0; 32], finalize: [0; 32], certified: false, payer: ctx.accounts.payer.key() });
        Ok(())
    }

    /// Counts the votes this transaction's ed25519 instructions verified: each must be a validator
    /// of the cblock's epoch voting Notar or Finalize on its slot and hash.
    pub fn attest_cblock(ctx: Context<AttestCblock>) -> Result<()> {
        let set = &ctx.accounts.set;
        // Both set creation paths validate membership and stake before writing this PDA.
        require!(set.total > 0 && set.validators.len() <= MAX_VALIDATORS, BridgeError::BadSet);
        let cblock = &mut ctx.accounts.cblock;
        let sysvar = &ctx.accounts.instructions;
        let current = ix_sysvar::load_current_index_checked(sysvar)? as usize;
        for index in 0..current {
            let ix = ix_sysvar::load_instruction_at_checked(index, sysvar)?;
            if ix.program_id != ED25519_PROGRAM {
                continue;
            }
            for (key, message) in ed25519_entries(&ix.data)? {
                let v = set.validators.iter().position(|x| x.key.to_bytes() == key).ok_or(BridgeError::BadVote)?;
                // Chain tag, then bincode Vote: validator, slot, Some(hash), kind.
                let mut signed = Vec::with_capacity(81);
                signed.extend_from_slice(&ctx.accounts.bridge.chain_id);
                signed.extend_from_slice(&(v as u64).to_le_bytes());
                signed.extend_from_slice(&cblock.slot.to_le_bytes());
                signed.push(1);
                signed.extend_from_slice(&cblock.hash);
                require!(message.len() == 85 && message[..81] == signed[..], BridgeError::BadVote);
                match u32::from_le_bytes(message[81..85].try_into().unwrap()) {
                    VOTE_NOTAR => cblock.notar[v / 8] |= 1 << (v % 8),
                    VOTE_FINALIZE => cblock.finalize[v / 8] |= 1 << (v % 8),
                    _ => return err!(BridgeError::BadVote),
                }
            }
        }
        let stake = |bits: &[u8; 32]| set.validators.iter().enumerate().filter(|(i, _)| bits[i / 8] & (1 << (i % 8)) != 0).map(|(_, v)| v.stake as u128).sum::<u128>();
        let total = set.total as u128;
        if stake(&cblock.finalize) * 100 >= total * 60 || stake(&cblock.notar) * 100 >= total * 80 {
            cblock.certified = true;
        }
        Ok(())
    }

    /// On Acrux: burns `amount` of a bridged token (the mint at `["mint", solana_mint]`) and records
    /// the withdrawal to `recipient` on Solana at `["withdrawal", sequence]`, for the cblock's outbox.
    pub fn withdraw(ctx: Context<Withdraw>, solana_mint: Pubkey, amount: u64, recipient: Pubkey) -> Result<()> {
        require!(amount > 0, BridgeError::ZeroAmount);
        require!(amount >= minimum_withdrawal(&ctx.accounts.minimum)?, BridgeError::BelowMinimumWithdrawal);
        token_burn(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Burn { mint: ctx.accounts.mint.to_account_info(), from: ctx.accounts.source.to_account_info(), authority: ctx.accounts.owner.to_account_info() },
            ),
            amount,
        )?;
        let outbound = &mut ctx.accounts.outbound;
        outbound.bump = ctx.bumps.outbound;
        let sequence = outbound.withdrawals;
        outbound.withdrawals += 1;
        ctx.accounts.record.set_inner(Withdrawal {
            sequence,
            owner: ctx.accounts.owner.key(),
            recipient,
            solana_mint,
            amount,
            slot: Clock::get()?.slot,
            bump: ctx.bumps.record,
        });
        Ok(())
    }

    /// On Acrux after the native cut-over: debits `amount` in Solana base units, converted to
    /// native lamports by the executor-installed gate, and writes the same withdrawal outbox record.
    /// The executor removes the burn account's excess lamports at the end of this slot.
    pub fn withdraw_native(ctx: Context<WithdrawNative>, amount: u64, recipient: Pubkey) -> Result<()> {
        require!(amount > 0, BridgeError::ZeroAmount);
        require!(amount >= minimum_withdrawal(&ctx.accounts.minimum)?, BridgeError::BelowMinimumWithdrawal);
        let native = &mut ctx.accounts.native;
        require!(native.lamports_per_base_unit > 0, BridgeError::InvalidNativeGate);
        let lamports = amount.checked_mul(native.lamports_per_base_unit).ok_or(BridgeError::NativeAmountOverflow)?;
        let withdrawn = native.withdrawn.checked_add(lamports).ok_or(BridgeError::NativeAmountOverflow)?;
        require!(withdrawn <= native.credited, BridgeError::UnbackedNativeWithdrawal);
        native.withdrawn = withdrawn;
        anchor_lang::system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                anchor_lang::system_program::Transfer {
                    from: ctx.accounts.owner.to_account_info(),
                    to: ctx.accounts.burn.to_account_info(),
                },
            ),
            lamports,
        )?;
        let outbound = &mut ctx.accounts.outbound;
        outbound.bump = ctx.bumps.outbound;
        let sequence = outbound.withdrawals;
        outbound.withdrawals = sequence.checked_add(1).ok_or(BridgeError::NativeAmountOverflow)?;
        ctx.accounts.record.set_inner(Withdrawal {
            sequence,
            owner: ctx.accounts.owner.key(),
            recipient,
            solana_mint: native.solana_mint,
            amount,
            slot: Clock::get()?.slot,
            bump: ctx.bumps.record,
        });
        Ok(())
    }

    /// On Solana: pays a withdrawal out of the mint's vault to `recipient`'s token account, proven
    /// against the outbox root of a certified cblock. Each sequence is paid once.
    pub fn release(ctx: Context<Release>, sequence: u64, recipient: Pubkey, amount: u64, proof: Vec<ProofNode>) -> Result<()> {
        require!(ctx.accounts.cblock.certified, BridgeError::NotCertified);
        let index = (sequence % RELEASES_PER_BUCKET) as usize;
        let mask = 1u8 << (index % 8);
        require!(ctx.accounts.released.bits[index / 8] & mask == 0, BridgeError::AlreadyReleased);
        let mint = ctx.accounts.mint.key();
        // bincode OutboxEntry::Withdrawal: variant (u32 1), sequence, Solana mint, recipient, amount.
        let mut entry = Vec::with_capacity(84);
        entry.extend_from_slice(&1u32.to_le_bytes());
        entry.extend_from_slice(&sequence.to_le_bytes());
        entry.extend_from_slice(mint.as_ref());
        entry.extend_from_slice(recipient.as_ref());
        entry.extend_from_slice(&amount.to_le_bytes());
        require!(merkle_root(&entry, &proof) == ctx.accounts.cblock.outbox_root, BridgeError::BadProof);
        let bump = ctx.bumps.vault;
        transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.destination.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[&[b"vault", mint.as_ref(), &[bump]]],
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;
        ctx.accounts.released.bucket = sequence / RELEASES_PER_BUCKET;
        ctx.accounts.released.bits[index / 8] |= mask;
        Ok(())
    }

    /// On Solana: returns a skipped deposit to its depositor's associated token account. Acrux's
    /// certified outbox names the sequence; the existing Solana record fixes who and what is paid.
    pub fn refund(ctx: Context<Refund>, sequence: u64, proof: Vec<ProofNode>) -> Result<()> {
        require!(ctx.accounts.cblock.certified, BridgeError::NotCertified);
        let index = (sequence % REFUNDS_PER_BUCKET) as usize;
        let mask = 1u8 << (index % 8);
        require!(ctx.accounts.refunded.bits[index / 8] & mask == 0, BridgeError::AlreadyRefunded);
        // bincode OutboxEntry::Refund: variant (u32 3), deposit sequence.
        let mut entry = Vec::with_capacity(12);
        entry.extend_from_slice(&3u32.to_le_bytes());
        entry.extend_from_slice(&sequence.to_le_bytes());
        require!(merkle_root(&entry, &proof) == ctx.accounts.cblock.outbox_root, BridgeError::BadProof);
        let mint = ctx.accounts.mint.key();
        let bump = ctx.bumps.vault;
        transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.destination.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[&[b"vault", mint.as_ref(), &[bump]]],
            ),
            ctx.accounts.record.amount,
            ctx.accounts.mint.decimals,
        )?;
        ctx.accounts.refunded.bucket = sequence / REFUNDS_PER_BUCKET;
        ctx.accounts.refunded.bits[index / 8] |= mask;
        Ok(())
    }

    /// On Solana: burns an epoch's native base-fee burn from its configured mint's vault.
    /// The epoch's last cblock commits the amount in Solana mint base units, paid once per epoch.
    pub fn burn(ctx: Context<BurnFees>, epoch: u64, amount: u64, proof: Vec<ProofNode>) -> Result<()> {
        require!(amount > 0, BridgeError::ZeroAmount);
        let cblock = &ctx.accounts.cblock;
        require!(cblock.certified, BridgeError::NotCertified);
        let cblocks_per_epoch = ctx.accounts.bridge.epoch_slots / 4;
        require!(cblock.epoch == epoch && cblock.slot % cblocks_per_epoch == cblocks_per_epoch - 1, BridgeError::BadFeeBurnEpoch);
        let index = (epoch % BURNS_PER_BUCKET) as usize;
        let mask = 1u8 << (index % 8);
        require!(ctx.accounts.burned.bits[index / 8] & mask == 0, BridgeError::AlreadyBurned);
        // bincode OutboxEntry::FeeBurn: variant (u32 2), epoch, amount.
        let mut entry = Vec::with_capacity(20);
        entry.extend_from_slice(&2u32.to_le_bytes());
        entry.extend_from_slice(&epoch.to_le_bytes());
        entry.extend_from_slice(&amount.to_le_bytes());
        require!(merkle_root(&entry, &proof) == cblock.outbox_root, BridgeError::BadProof);
        let mint = ctx.accounts.mint.key();
        let bump = ctx.bumps.vault;
        token_burn(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Burn {
                    mint: ctx.accounts.mint.to_account_info(),
                    from: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[&[b"vault", mint.as_ref(), &[bump]]],
            ),
            amount,
        )?;
        ctx.accounts.burned.bucket = epoch / BURNS_PER_BUCKET;
        ctx.accounts.burned.bits[index / 8] |= mask;
        Ok(())
    }

    pub fn upgrade(ctx: Context<Upgrade>, program: Pubkey, buffer_hash: [u8; 32], nonce: u64, proof: Vec<ProofNode>) -> Result<()> {
        let accounts = &ctx.accounts;
        require!(accounts.cblock.certified, BridgeError::NotCertified);
        let mut entry = [0u8; 76];
        entry[..4].copy_from_slice(&4u32.to_le_bytes());
        entry[4..36].copy_from_slice(program.as_ref());
        entry[36..68].copy_from_slice(&buffer_hash);
        entry[68..].copy_from_slice(&nonce.to_le_bytes());
        require!(merkle_root(&entry, &proof) == accounts.cblock.outbox_root, BridgeError::BadProof);
        require_keys_eq!(accounts.target_program.key(), program, BridgeError::BadUpgradeProgram);
        require_keys_eq!(*accounts.buffer.owner, bpf_loader_upgradeable::ID, BridgeError::BadUpgradeBuffer);
        let authority = accounts.upgrade_authority.key();
        {
            let data = accounts.buffer.try_borrow_data()?;
            let metadata = UpgradeableLoaderState::size_of_buffer_metadata();
            require!(data.len() >= metadata && data[..5] == [1, 0, 0, 0, 1]
                && &data[5..metadata] == authority.as_ref(), BridgeError::BadUpgradeBuffer);
            require!(hashv(&[&data[metadata..]]).to_bytes() == buffer_hash, BridgeError::BadBufferHash);
        }
        let ix = bpf_loader_upgradeable::upgrade(&program, &accounts.buffer.key(), &authority, &accounts.spill.key());
        invoke_signed(&ix, &[
            accounts.program_data.to_account_info(), accounts.target_program.to_account_info(),
            accounts.buffer.to_account_info(), accounts.spill.to_account_info(), accounts.rent.to_account_info(),
            accounts.clock.to_account_info(), accounts.upgrade_authority.to_account_info(), accounts.bpf_loader_upgradeable.to_account_info(),
        ], &[&[b"upgrade_authority", &[ctx.bumps.upgrade_authority]]])?;
        ctx.accounts.used_nonce.set_inner(UpgradeRecord { program, buffer_hash, nonce });
        Ok(())
    }

    /// Expands a pre-upgrade cblock without losing votes, certification or its rent recipient.
    pub fn widen_cblock(ctx: Context<WidenCblock>, hash: [u8; 32]) -> Result<()> {
        let account = &ctx.accounts.cblock;
        let new_len = 8 + Cblock::INIT_SPACE;
        {
            let data = account.try_borrow_data()?;
            require!(data.len() == new_len - 56 && data[..8] == Cblock::DISCRIMINATOR[..]
                && data[24..56] == hash, BridgeError::BadPreimage);
        }
        let top_up = Rent::get()?.minimum_balance(new_len).saturating_sub(account.lamports());
        if top_up > 0 {
            anchor_lang::system_program::transfer(CpiContext::new(ctx.accounts.system_program.to_account_info(),
                anchor_lang::system_program::Transfer { from: ctx.accounts.payer.to_account_info(), to: account.to_account_info() }), top_up)?;
        }
        account.realloc(new_len, false)?;
        let mut data = account.try_borrow_mut_data()?;
        data.copy_within(96..129, 152);
        data.copy_within(92..96, 120);
        data[92..120].fill(0);
        data[124..152].fill(0);
        Ok(())
    }

    /// Hands the light client on to `epoch`: the validator set a certified cblock of the epoch
    /// before carries in its outbox, proven against the outbox root.
    pub fn hand_off(ctx: Context<HandOff>, epoch: u64, validators: Vec<Validator>, proof: Vec<ProofNode>) -> Result<()> {
        let cblock = &ctx.accounts.cblock;
        require!(cblock.certified && cblock.epoch.checked_add(1) == Some(epoch), BridgeError::NotCertified);
        let total = validated_stake(&validators)?;
        // bincode OutboxEntry::ValidatorSet: variant (u32 0), epoch, then the (key, stake) list.
        let mut entry = Vec::with_capacity(20 + validators.len() * 40);
        entry.extend_from_slice(&0u32.to_le_bytes());
        entry.extend_from_slice(&epoch.to_le_bytes());
        entry.extend_from_slice(&(validators.len() as u64).to_le_bytes());
        for v in &validators {
            entry.extend_from_slice(v.key.as_ref());
            entry.extend_from_slice(&v.stake.to_le_bytes());
        }
        require!(merkle_root(&entry, &proof) == cblock.outbox_root, BridgeError::BadProof);

        ctx.accounts.next.set_inner(ValidatorSet { epoch, total, validators, payer: ctx.accounts.payer.key() });
        Ok(())
    }

    /// Returns a posted cblock's rent to its payer. Only its payer can discard it, so another
    /// relayer cannot close it between attestation and release. It can be posted again when needed.
    pub fn close_cblock(_ctx: Context<CloseCblock>) -> Result<()> {
        Ok(())
    }

    /// Returns an old validator set's rent to its payer, retaining the newest two sets.
    /// The relayer releases all pending withdrawals of the old epoch before it calls this.
    pub fn close_validator_set(ctx: Context<CloseValidatorSet>) -> Result<()> {
        require!(ctx.accounts.newest.epoch.saturating_sub(ctx.accounts.set.epoch) >= 2, BridgeError::RecentValidatorSet);
        Ok(())
    }
}

pub const MAX_VALIDATORS: usize = 256;

fn validated_stake(validators: &[Validator]) -> Result<u64> {
    require!(!validators.is_empty() && validators.len() <= MAX_VALIDATORS, BridgeError::BadSet);
    let mut total = 0u64;
    for (index, validator) in validators.iter().enumerate() {
        require!(validator.stake > 0 && !validators[..index].iter().any(|earlier| earlier.key == validator.key), BridgeError::BadSet);
        total = total.checked_add(validator.stake).ok_or(BridgeError::BadSet)?;
    }
    Ok(total)
}
pub const RELEASES_PER_BUCKET: u64 = 8192;
pub const REFUNDS_PER_BUCKET: u64 = 8192;
pub const BURNS_PER_BUCKET: u64 = 8192;
const VOTE_NOTAR: u32 = 0;
const VOTE_FINALIZE: u32 = 4;
const ED25519_PROGRAM: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");

fn mint_ceiling(configured: &AccountInfo, mint: &Pubkey) -> Result<Option<u64>> {
    require!(!configured.executable, BridgeError::InvalidCeiling);
    if configured.owner == &anchor_lang::system_program::ID && configured.data_is_empty() {
        return Ok(None);
    }
    require_keys_eq!(*configured.owner, crate::ID, BridgeError::InvalidCeiling);
    let data = configured.try_borrow_data()?;
    require!(data.len() == 8 + MintCeiling::INIT_SPACE, BridgeError::InvalidCeiling);
    let ceiling = MintCeiling::try_deserialize(&mut &data[..]).map_err(|_| BridgeError::InvalidCeiling)?;
    require_keys_eq!(ceiling.mint, *mint, BridgeError::InvalidCeiling);
    Ok(Some(ceiling.max_amount))
}

/// The required per-mint minimum PDA may be absent only when the chain rule has no floor.
fn minimum_withdrawal(configured: &AccountInfo) -> Result<u64> {
    require!(!configured.executable, BridgeError::InvalidMinimum);
    if configured.owner == &anchor_lang::system_program::ID && configured.data_is_empty() {
        return Ok(0);
    }
    require_keys_eq!(*configured.owner, crate::ID, BridgeError::InvalidMinimum);
    let data = configured.try_borrow_data()?;
    require!(data.len() == 16 && data[..8] == MinimumWithdrawal::DISCRIMINATOR[..], BridgeError::InvalidMinimum);
    Ok(u64::from_le_bytes(data[8..16].try_into().unwrap()))
}

/// The outbox root an entry and its proof lead to: the entry's SHA-256, hashed up with each sibling.
fn merkle_root(entry: &[u8], proof: &[ProofNode]) -> [u8; 32] {
    proof.iter().fold(hashv(&[entry]).to_bytes(), |node, step| {
        if step.left { hashv(&[&step.hash, &node]) } else { hashv(&[&node, &step.hash]) }.to_bytes()
    })
}

/// The public key and message of every signature an ed25519 precompile instruction verified,
/// each held in the instruction's own data.
fn ed25519_entries(data: &[u8]) -> Result<Vec<([u8; 32], Vec<u8>)>> {
    let count = *data.first().ok_or(BridgeError::BadVote)? as usize;
    let u16_at = |o: usize| -> Result<usize> { Ok(data.get(o..o + 2).map(|b| u16::from_le_bytes([b[0], b[1]]) as usize).ok_or(BridgeError::BadVote)?) };
    (0..count)
        .map(|i| {
            // Offsets: signature, its instruction, public key, its instruction, message, size, its instruction.
            let o = 2 + i * 14;
            for at in [o + 2, o + 6, o + 12] {
                require!(u16_at(at)? == u16::MAX as usize, BridgeError::BadVote);
            }
            let (key_at, message_at, message_len) = (u16_at(o + 4)?, u16_at(o + 8)?, u16_at(o + 10)?);
            let key: [u8; 32] = data.get(key_at..key_at + 32).ok_or(BridgeError::BadVote)?.try_into().unwrap();
            Ok((key, data.get(message_at..message_at + message_len).ok_or(BridgeError::BadVote)?.to_vec()))
        })
        .collect()
}

#[account]
#[derive(InitSpace)]
pub struct Bridge {
    /// Deposits made so far; the next deposit's sequence number.
    pub deposits: u64,
    pub bump: u8,
    /// Seeds the first validator set.
    pub authority: Pubkey,
    /// An Acrux epoch's length in slots.
    pub epoch_slots: u64,
    /// The only epoch the authority can seed directly.
    pub first_epoch: u64,
    pub seeded: bool,
    /// Prefix of every validator's signed vote, unique to this Acrux chain.
    pub chain_id: [u8; 32],
}

/// A mint admitted by the bridge authority, at `["allowed", mint]`.
#[account]
#[derive(InitSpace)]
pub struct AllowedMint {
    pub mint: Pubkey,
}

#[account]
#[derive(InitSpace)]
pub struct MintCeiling {
    pub mint: Pubkey,
    pub max_amount: u64,
}

#[account]
#[derive(InitSpace)]
pub struct UpgradeRecord {
    pub program: Pubkey,
    pub buffer_hash: [u8; 32],
    pub nonce: u64,
}

/// The immutable Solana mint for native fee burns, at `["fee_burn_config"]`.
#[account]
#[derive(InitSpace)]
pub struct FeeBurnConfig {
    pub mint: Pubkey,
}

/// Permanent replay guards for 8,192 fee-burn epochs, at `["fee_burn", epoch / 8192]`.
#[account]
#[derive(InitSpace)]
pub struct Burned {
    pub bucket: u64,
    /// Low bit first within each byte; a bit is set only after the burn succeeds.
    pub bits: [u8; 1024],
}

/// One deposit, at `["deposit", sequence]`.
#[account]
#[derive(InitSpace)]
pub struct DepositRecord {
    pub sequence: u64,
    pub depositor: Pubkey,
    /// The Acrux address the deposit is credited to.
    pub recipient: Pubkey,
    pub mint: Pubkey,
    /// What the vault received, in the mint's base units.
    pub amount: u64,
    /// The Solana slot the deposit landed in.
    pub slot: u64,
    pub bump: u8,
}

/// On Acrux: the withdrawals made so far, at `["outbound"]`.
#[account]
#[derive(InitSpace)]
pub struct Outbound {
    pub withdrawals: u64,
    pub bump: u8,
}

/// Acrux's rule installs this account before transactions at the bridge activation slot.
/// There is no program instruction that changes it.
#[account]
#[derive(InitSpace)]
pub struct MinimumWithdrawal {
    pub amount: u64,
}

/// Installed only by Acrux's executor at the configured native cut-over. Its credited, withdrawn
/// and reserve counters use native lamports. No instruction creates this account.
#[account]
#[derive(InitSpace)]
pub struct NativeGate {
    pub solana_mint: Pubkey,
    pub lamports_per_base_unit: u64,
    pub credited: u64,
    pub withdrawn: u64,
    pub reserve: u64,
    pub slot: u64,
}

/// On Acrux: one withdrawal, at `["withdrawal", sequence]`.
#[account]
#[derive(InitSpace)]
pub struct Withdrawal {
    pub sequence: u64,
    pub owner: Pubkey,
    /// The Solana address paid out of the vault.
    pub recipient: Pubkey,
    pub solana_mint: Pubkey,
    pub amount: u64,
    /// The Acrux slot of the burn; its cblock's outbox carries the withdrawal.
    pub slot: u64,
    pub bump: u8,
}

/// On Solana: replay guards for 8,192 withdrawals, at `["released", sequence / 8192]`.
#[account]
#[derive(InitSpace)]
pub struct Released {
    pub bucket: u64,
    /// Low bit first within each byte; a bit is set only after the payout succeeds.
    pub bits: [u8; 1024],
}

/// On Solana: replay guards for 8,192 deposit refunds, at `["refunded", sequence / 8192]`.
#[account]
#[derive(InitSpace)]
pub struct Refunded {
    pub bucket: u64,
    /// Low bit first within each byte; a bit is set only after the refund succeeds.
    pub bits: [u8; 1024],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct Validator {
    pub key: Pubkey,
    pub stake: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct ProofNode {
    /// Whether the sibling sits left of the running hash.
    pub left: bool,
    pub hash: [u8; 32],
}

/// Acrux's validators and stakes for one epoch, at `["set", epoch]`.
#[account]
#[derive(InitSpace)]
pub struct ValidatorSet {
    pub epoch: u64,
    pub total: u64,
    #[max_len(256)]
    pub validators: Vec<Validator>,
    /// Receives the rent when this account is closed.
    pub payer: Pubkey,
}

/// A cblock posted to the light client, at `["cblock", hash]`, with the validators that voted for
/// it as bits by their index in the set.
#[account]
#[derive(InitSpace)]
pub struct Cblock {
    pub slot: u64,
    pub epoch: u64,
    pub hash: [u8; 32],
    pub outbox_root: [u8; 32],
    pub notar: [u8; 32],
    pub finalize: [u8; 32],
    pub certified: bool,
    /// Receives the rent when this account is closed.
    pub payer: Pubkey,
}

#[event]
pub struct Deposited {
    pub sequence: u64,
    pub depositor: Pubkey,
    pub recipient: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub slot: u64,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 8 + Bridge::INIT_SPACE, seeds = [b"bridge"], bump)]
    pub bridge: Account<'info, Bridge>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ BridgeError::NotUpgradeAuthority)]
    pub program: Program<'info, crate::program::AcruxBridge>,
    #[account(constraint = program_data.upgrade_authority_address == Some(payer.key()) @ BridgeError::NotUpgradeAuthority)]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AllowMint<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(seeds = [b"bridge"], bump = bridge.bump, has_one = authority)]
    pub bridge: Account<'info, Bridge>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(init, payer = authority, space = 8 + AllowedMint::INIT_SPACE, seeds = [b"allowed", mint.key().as_ref()], bump)]
    pub allowed: Account<'info, AllowedMint>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetCeiling<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(seeds = [b"bridge"], bump = bridge.bump, has_one = authority)]
    pub bridge: Account<'info, Bridge>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(init_if_needed, payer = authority, space = 8 + MintCeiling::INIT_SPACE, seeds = [b"ceiling", mint.key().as_ref()], bump)]
    pub ceiling: Account<'info, MintCeiling>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitFeeBurnConfig<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(seeds = [b"bridge"], bump = bridge.bump, has_one = authority)]
    pub bridge: Account<'info, Bridge>,
    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(init, payer = authority, space = 8 + FeeBurnConfig::INIT_SPACE, seeds = [b"fee_burn_config"], bump)]
    pub config: Account<'info, FeeBurnConfig>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub depositor: Signer<'info>,
    #[account(mut, seeds = [b"bridge"], bump = bridge.bump)]
    pub bridge: Account<'info, Bridge>,
    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(seeds = [b"allowed", mint.key().as_ref()], bump, has_one = mint)]
    pub allowed: Account<'info, AllowedMint>,
    /// CHECK: the PDA may be absent. The handler verifies its owner, type and mint.
    #[account(seeds = [b"ceiling", mint.key().as_ref()], bump)]
    pub ceiling: UncheckedAccount<'info>,
    #[account(mut, token::mint = mint, token::authority = depositor, token::token_program = token_program)]
    pub source: InterfaceAccount<'info, TokenAccount>,
    /// The mint's vault: a token account at `["vault", mint]` that is its own authority, created
    /// by the mint's first deposit.
    #[account(
        init_if_needed,
        payer = depositor,
        seeds = [b"vault", mint.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = vault,
        token::token_program = token_program,
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(
        init,
        payer = depositor,
        space = 8 + DepositRecord::INIT_SPACE,
        seeds = [b"deposit", bridge.deposits.to_le_bytes().as_ref()],
        bump,
    )]
    pub record: Account<'info, DepositRecord>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(epoch: u64, validators: Vec<Validator>)]
pub struct InitValidatorSet<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(mut, seeds = [b"bridge"], bump = bridge.bump, has_one = authority)]
    pub bridge: Account<'info, Bridge>,
    #[account(init, payer = authority, space = 8 + 8 + 8 + 4 + validators.len() * Validator::INIT_SPACE + 32, seeds = [b"set", epoch.to_le_bytes().as_ref()], bump)]
    pub set: Account<'info, ValidatorSet>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(hash: [u8; 32])]
pub struct PostCblock<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"bridge"], bump = bridge.bump)]
    pub bridge: Account<'info, Bridge>,
    #[account(init, payer = payer, space = 8 + Cblock::INIT_SPACE, seeds = [b"cblock", hash.as_ref()], bump)]
    pub cblock: Account<'info, Cblock>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AttestCblock<'info> {
    #[account(seeds = [b"bridge"], bump = bridge.bump)]
    pub bridge: Account<'info, Bridge>,
    #[account(mut, seeds = [b"cblock", cblock.hash.as_ref()], bump)]
    pub cblock: Account<'info, Cblock>,
    #[account(seeds = [b"set", cblock.epoch.to_le_bytes().as_ref()], bump)]
    pub set: Account<'info, ValidatorSet>,
    /// CHECK: the instructions sysvar, checked by address.
    #[account(address = ix_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(solana_mint: Pubkey)]
pub struct Withdraw<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, seeds = [b"mint", solana_mint.as_ref()], bump, mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    /// CHECK: the exact per-mint PDA is mandatory; the handler validates its owner and data.
    #[account(seeds = [b"minimum", solana_mint.as_ref()], bump)]
    pub minimum: UncheckedAccount<'info>,
    #[account(mut, token::mint = mint, token::authority = owner, token::token_program = token_program)]
    pub source: InterfaceAccount<'info, TokenAccount>,
    #[account(init_if_needed, payer = owner, space = 8 + Outbound::INIT_SPACE, seeds = [b"outbound"], bump)]
    pub outbound: Account<'info, Outbound>,
    #[account(
        init,
        payer = owner,
        space = 8 + Withdrawal::INIT_SPACE,
        seeds = [b"withdrawal", outbound.withdrawals.to_le_bytes().as_ref()],
        bump,
    )]
    pub record: Account<'info, Withdrawal>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct WithdrawNative<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, seeds = [b"native"], bump)]
    pub native: Account<'info, NativeGate>,
    /// CHECK: exact per-mint PDA; its owner and data are checked before any native debit.
    #[account(seeds = [b"minimum", native.solana_mint.as_ref()], bump)]
    pub minimum: UncheckedAccount<'info>,
    /// CHECK: the executor installs this empty bridge-owned account and removes its excess.
    #[account(mut, seeds = [b"native_burn"], bump, owner = crate::ID, constraint = !burn.executable && burn.data_is_empty() @ BridgeError::InvalidNativeGate)]
    pub burn: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = owner, space = 8 + Outbound::INIT_SPACE, seeds = [b"outbound"], bump)]
    pub outbound: Account<'info, Outbound>,
    #[account(init, payer = owner, space = 8 + Withdrawal::INIT_SPACE, seeds = [b"withdrawal", outbound.withdrawals.to_le_bytes().as_ref()], bump)]
    pub record: Account<'info, Withdrawal>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(sequence: u64, recipient: Pubkey)]
pub struct Release<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"cblock", cblock.hash.as_ref()], bump)]
    pub cblock: Account<'info, Cblock>,
    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, seeds = [b"vault", mint.key().as_ref()], bump, token::mint = mint, token::token_program = token_program)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint, token::authority = recipient, token::token_program = token_program)]
    pub destination: InterfaceAccount<'info, TokenAccount>,
    #[account(init_if_needed, payer = payer, space = 8 + Released::INIT_SPACE, seeds = [b"released", (sequence / RELEASES_PER_BUCKET).to_le_bytes().as_ref()], bump)]
    pub released: Box<Account<'info, Released>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(sequence: u64)]
pub struct Refund<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"cblock", cblock.hash.as_ref()], bump)]
    pub cblock: Account<'info, Cblock>,
    #[account(seeds = [b"deposit", sequence.to_le_bytes().as_ref()], bump = record.bump, has_one = mint)]
    pub record: Account<'info, DepositRecord>,
    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, seeds = [b"vault", mint.key().as_ref()], bump, token::mint = mint, token::authority = vault, token::token_program = token_program)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = mint,
        token::authority = record.depositor,
        token::token_program = token_program,
        address = get_associated_token_address_with_program_id(&record.depositor, &mint.key(), &token_program.key()) @ BridgeError::BadRefundDestination,
    )]
    pub destination: InterfaceAccount<'info, TokenAccount>,
    #[account(init_if_needed, payer = payer, space = 8 + Refunded::INIT_SPACE, seeds = [b"refunded", (sequence / REFUNDS_PER_BUCKET).to_le_bytes().as_ref()], bump)]
    pub refunded: Box<Account<'info, Refunded>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(epoch: u64)]
pub struct BurnFees<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"bridge"], bump = bridge.bump)]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"fee_burn_config"], bump, has_one = mint @ BridgeError::WrongFeeBurnMint)]
    pub config: Account<'info, FeeBurnConfig>,
    #[account(seeds = [b"cblock", cblock.hash.as_ref()], bump)]
    pub cblock: Account<'info, Cblock>,
    #[account(mut, mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, seeds = [b"vault", mint.key().as_ref()], bump, token::mint = mint, token::authority = vault, token::token_program = token_program)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(init_if_needed, payer = payer, space = 8 + Burned::INIT_SPACE, seeds = [b"fee_burn", (epoch / BURNS_PER_BUCKET).to_le_bytes().as_ref()], bump)]
    pub burned: Box<Account<'info, Burned>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(epoch: u64, validators: Vec<Validator>)]
pub struct HandOff<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"cblock", cblock.hash.as_ref()], bump)]
    pub cblock: Account<'info, Cblock>,
    #[account(init, payer = payer, space = 8 + 8 + 8 + 4 + validators.len() * Validator::INIT_SPACE + 32, seeds = [b"set", epoch.to_le_bytes().as_ref()], bump)]
    pub next: Account<'info, ValidatorSet>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(program: Pubkey, buffer_hash: [u8; 32], nonce: u64)]
pub struct Upgrade<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"cblock", cblock.hash.as_ref()], bump)]
    pub cblock: Account<'info, Cblock>,
    #[account(init, payer = payer, space = 8 + UpgradeRecord::INIT_SPACE, seeds = [b"upgrade", nonce.to_le_bytes().as_ref()], bump)]
    pub used_nonce: Account<'info, UpgradeRecord>,
    /// CHECK: signs the loader CPI with the bridge's seeds.
    #[account(seeds = [b"upgrade_authority"], bump)]
    pub upgrade_authority: UncheckedAccount<'info>,
    /// CHECK: bound to the certified program key in the handler and verified by the loader.
    #[account(mut)]
    pub target_program: UncheckedAccount<'info>,
    /// CHECK: the loader instruction derives this address from the certified program key.
    #[account(mut)]
    pub program_data: UncheckedAccount<'info>,
    /// CHECK: the handler checks loader ownership, authority and the hash of the program bytes.
    #[account(mut)]
    pub buffer: UncheckedAccount<'info>,
    #[account(seeds = [b"bridge"], bump = bridge.bump)]
    pub bridge: Account<'info, Bridge>,
    /// CHECK: loader rent goes to the bridge authority, including on permissionless submission.
    #[account(mut, address = bridge.authority)]
    pub spill: UncheckedAccount<'info>,
    pub rent: Sysvar<'info, Rent>,
    pub clock: Sysvar<'info, Clock>,
    /// CHECK: only the canonical loader can receive the PDA signature.
    #[account(address = bpf_loader_upgradeable::ID)]
    pub bpf_loader_upgradeable: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(hash: [u8; 32])]
pub struct WidenCblock<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: legacy size, discriminator and hash are verified before conversion.
    #[account(mut, seeds = [b"cblock", hash.as_ref()], bump, owner = crate::ID)]
    pub cblock: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CloseCblock<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [b"cblock", cblock.hash.as_ref()], bump, has_one = payer, close = payer)]
    pub cblock: Account<'info, Cblock>,
}

#[derive(Accounts)]
pub struct CloseValidatorSet<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [b"set", set.epoch.to_le_bytes().as_ref()], bump, has_one = payer, close = payer)]
    pub set: Account<'info, ValidatorSet>,
    #[account(seeds = [b"set", newest.epoch.to_le_bytes().as_ref()], bump)]
    pub newest: Account<'info, ValidatorSet>,
}

#[error_code]
pub enum BridgeError {
    #[msg("A deposit moves more than nothing.")]
    ZeroAmount,
    #[msg("An epoch is a positive number of cblocks.")]
    BadEpoch,
    #[msg("A validator set holds 1 to 256 validators.")]
    BadSet,
    #[msg("The preimage and outbox root do not hash to the cblock's hash.")]
    BadPreimage,
    #[msg("A signature is not a validator's Notar or Finalize vote on this cblock.")]
    BadVote,
    #[msg("The cblock is not certified in the epoch before the set it hands on.")]
    NotCertified,
    #[msg("The validator set is not in the cblock's outbox.")]
    BadProof,
    #[msg("The newest two validator sets stay open.")]
    RecentValidatorSet,
    #[msg("Only the program's upgrade authority can initialize the bridge.")]
    NotUpgradeAuthority,
    #[msg("The first validator epoch can be seeded only once.")]
    AlreadySeeded,
    #[msg("The chain tag must be set.")]
    BadChainId,
    #[msg("This withdrawal has already been released.")]
    AlreadyReleased,
    #[msg("The withdrawal minimum account is invalid.")]
    InvalidMinimum,
    #[msg("The withdrawal amount is below this mint's configured minimum.")]
    BelowMinimumWithdrawal,
    #[msg("The native bridge gate or burn account is invalid.")]
    InvalidNativeGate,
    #[msg("The native withdrawal amount overflows its configured scale or counter.")]
    NativeAmountOverflow,
    #[msg("The native withdrawal exceeds the tokens credited from Solana.")]
    UnbackedNativeWithdrawal,
    #[msg("This fee-burn epoch has already been burned.")]
    AlreadyBurned,
    #[msg("A fee burn belongs to the last cblock of its epoch.")]
    BadFeeBurnEpoch,
    #[msg("Fee burns use the immutable configured native mint.")]
    WrongFeeBurnMint,
    #[msg("This deposit has already been refunded.")]
    AlreadyRefunded,
    #[msg("A refund goes to the depositor's associated token account.")]
    BadRefundDestination,
    #[msg("The target program differs from the certified upgrade.")]
    BadUpgradeProgram,
    #[msg("The upgrade buffer must belong to the loader and name the bridge upgrade authority.")]
    BadUpgradeBuffer,
    #[msg("The program bytes differ from the certified buffer hash.")]
    BadBufferHash,
    #[msg("The mint ceiling account is invalid.")]
    InvalidCeiling,
    #[msg("The deposit would exceed the mint's vault ceiling.")]
    CeilingExceeded,
}
