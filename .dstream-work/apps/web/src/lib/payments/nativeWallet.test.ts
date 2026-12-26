import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccountInstruction, createTransferCheckedInstruction, getAssociatedTokenAddress } from "./solanaTokenInstructions";
import { getNativeWalletCapability, sendNativeWalletPayment } from "./nativeWallet";

const sender = Keypair.fromSeed(new Uint8Array(32).fill(1)).publicKey;
const recipient = Keypair.fromSeed(new Uint8Array(32).fill(2)).publicKey;
const mint = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const tokenProgram = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const associatedProgram = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

function wallet(t: TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const transactions: Transaction[] = [];
  const provider = {
    isPhantom: true,
    connect: async () => ({ publicKey: sender }),
    signAndSendTransaction: async (transaction: Transaction) => {
      transactions.push(transaction);
      return { signature: "controlled-provider-signature" };
    }
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { solana: provider } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected external request in wallet regression test."); });
  t.mock.method(Connection.prototype, "getLatestBlockhash", async () => ({ blockhash: sender.toBase58(), lastValidBlockHeight: 100 }));
  const confirmation = t.mock.method(Connection.prototype, "confirmTransaction", async () => ({ context: { slot: 1 }, value: { err: null } }));
  return { provider, transactions, confirmation };
}

test("maintained token SDK derives the same associated accounts and retains off-curve refusal", async () => {
  for (const owner of [sender, recipient]) {
    const [expected] = PublicKey.findProgramAddressSync([owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], associatedProgram);
    assert.equal((await getAssociatedTokenAddress(mint, owner)).toBase58(), expected.toBase58());
  }
  const [offCurve] = PublicKey.findProgramAddressSync([Buffer.from("wallet-refusal")], associatedProgram);
  await assert.rejects(getAssociatedTokenAddress(mint, offCurve), /on-curve/);
});

test("token instructions preserve program, ordering, signer flags, exact u64 amount and decimals", async () => {
  const source = await getAssociatedTokenAddress(mint, sender);
  const destination = await getAssociatedTokenAddress(mint, recipient);
  const create = createAssociatedTokenAccountInstruction(sender, destination, recipient, mint);
  assert.equal(create.programId.toBase58(), associatedProgram.toBase58());
  assert.deepEqual(create.keys.map(k => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), [
    [sender.toBase58(), true, true], [destination.toBase58(), false, true],
    [recipient.toBase58(), false, false], [mint.toBase58(), false, false],
    ["11111111111111111111111111111111", false, false], [tokenProgram.toBase58(), false, false]
  ]);
  assert.deepEqual([...create.data], [0]);
  for (const amount of [1n, 1_234_567n, (1n << 64n) - 1n]) {
    const transfer = createTransferCheckedInstruction(source, mint, destination, sender, amount, 6);
    assert.equal(transfer.programId.toBase58(), tokenProgram.toBase58());
    assert.deepEqual(transfer.keys.map(k => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), [
      [source.toBase58(), false, true], [mint.toBase58(), false, false],
      [destination.toBase58(), false, true], [sender.toBase58(), true, false]
    ]);
    assert.equal(transfer.data.length, 10);
    assert.equal(transfer.data[0], 12);
    assert.equal(transfer.data.readBigUInt64LE(1), amount);
    assert.equal(transfer.data[9], 6);
  }
  assert.throws(() => createTransferCheckedInstruction(source, mint, destination, sender, 1n << 64n, 6));
  assert.throws(() => createTransferCheckedInstruction(source, mint, destination, sender, -1n, 6));
});

test("SOL send retains Phantom transaction, exact lamports, fee payer and confirmation", async t => {
  const { transactions, confirmation } = wallet(t);
  const result = await sendNativeWalletPayment({ asset: "sol", address: recipient.toBase58(), network: "solana", amount: "1.000000001" });
  assert.deepEqual(result, { ok: true, provider: "phantom", txId: "controlled-provider-signature" });
  assert.equal(transactions.length, 1);
  const tx = transactions[0];
  assert.equal(tx.feePayer?.toBase58(), sender.toBase58());
  assert.equal(tx.recentBlockhash, sender.toBase58());
  assert.equal(tx.instructions.length, 1);
  assert.equal(tx.instructions[0].data.readBigUInt64LE(4), 1_000_000_001n);
  assert.equal(confirmation.mock.callCount(), 1);
});

test("USDC send creates only a missing recipient account and retains checked transfer", async t => {
  const { transactions } = wallet(t);
  const source = await getAssociatedTokenAddress(mint, sender);
  t.mock.method(Connection.prototype, "getAccountInfo", async (account: PublicKey) => account.equals(source)
    ? { data: Buffer.alloc(0), executable: false, lamports: 1, owner: tokenProgram, rentEpoch: 0 } : null);
  const result = await sendNativeWalletPayment({ asset: "usdc", address: recipient.toBase58(), network: "solana", amount: "1.234567" });
  assert.equal(result.ok, true);
  assert.equal(transactions.length, 1);
  assert.equal(transactions[0].instructions.length, 2);
  assert.equal(transactions[0].instructions[0].programId.toBase58(), associatedProgram.toBase58());
  assert.equal(transactions[0].instructions[1].data.readBigUInt64LE(1), 1_234_567n);
  assert.equal(transactions[0].instructions[1].data[9], 6);
});

test("existing token recipient does not get another creation instruction", async t => {
  const { transactions } = wallet(t);
  t.mock.method(Connection.prototype, "getAccountInfo", async () => ({ data: Buffer.alloc(0), executable: false, lamports: 1, owner: tokenProgram, rentEpoch: 0 }));
  const result = await sendNativeWalletPayment({ asset: "usdt", address: recipient.toBase58(), network: "solana", amount: "2" });
  assert.equal(result.ok, true);
  assert.equal(transactions[0].instructions.length, 1);
  assert.equal(transactions[0].instructions[0].data.readBigUInt64LE(1), 2_000_000n);
});

test("missing sender token account refuses before wallet signing", async t => {
  const { transactions, confirmation } = wallet(t);
  t.mock.method(Connection.prototype, "getAccountInfo", async () => null);
  const result = await sendNativeWalletPayment({ asset: "usdc", address: recipient.toBase58(), network: "solana", amount: "1" });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /no USDC token account/);
  assert.equal(transactions.length, 0);
  assert.equal(confirmation.mock.callCount(), 0);
});

test("unsupported network and excess token precision refuse without signing", async t => {
  const { transactions } = wallet(t);
  for (const method of [
    { asset: "sol" as const, address: recipient.toBase58(), network: "unexpected", amount: "1" },
    { asset: "usdc" as const, address: recipient.toBase58(), network: "devnet", amount: "1" },
    { asset: "usdc" as const, address: recipient.toBase58(), network: "solana", amount: "1.0000001" }
  ]) assert.equal((await sendNativeWalletPayment(method)).ok, false);
  assert.equal(transactions.length, 0);
});

test("provider rejection, missing signature and failed confirmation never retry payment", async t => {
  const { provider, transactions, confirmation } = wallet(t);
  const method = { asset: "sol" as const, address: recipient.toBase58(), network: "solana", amount: "1" };
  const send = t.mock.method(provider, "signAndSendTransaction", async () => { throw new Error("User rejected"); });
  assert.equal((await sendNativeWalletPayment(method)).ok, false);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(confirmation.mock.callCount(), 0);
  send.mock.mockImplementation(async () => ({ signature: "" }));
  assert.equal((await sendNativeWalletPayment(method)).ok, false);
  assert.equal(send.mock.callCount(), 2);
  assert.equal(confirmation.mock.callCount(), 0);
  send.mock.mockImplementation(async () => ({ signature: "controlled-provider-signature" }));
  confirmation.mock.mockImplementation(async () => { throw new Error("Confirmation unavailable"); });
  assert.equal((await sendNativeWalletPayment(method)).ok, false);
  assert.equal(send.mock.callCount(), 3);
  assert.equal(confirmation.mock.callCount(), 1);
  assert.equal(transactions.length, 0);
});

test("wallet capabilities keep non-Solana URI fallbacks", t => {
  wallet(t);
  for (const method of [
    { asset: "btc" as const, address: "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh" },
    { asset: "eth" as const, address: "0x1111111111111111111111111111111111111111", network: "ethereum" },
    { asset: "trx" as const, address: "TXVTmM7in6PZLJ7uH1WfLYv9XKLhFLxnkF" }
  ]) assert.equal(getNativeWalletCapability(method).mode, "wallet_uri");
});
