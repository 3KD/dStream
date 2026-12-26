"use client";

import { address, createNoopSigner, isSignerRole, isWritableRole, type Instruction } from "@solana/kit";
import { findAssociatedTokenPda, getCreateAssociatedTokenInstruction, getTransferCheckedInstruction, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";

// Preserve Phantom's existing Transaction API while using maintained token codecs.
function toWalletInstruction(instruction: Instruction): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(instruction.programAddress),
    keys: (instruction.accounts ?? []).map((account) => ({
      pubkey: new PublicKey(account.address),
      isSigner: isSignerRole(account.role),
      isWritable: isWritableRole(account.role)
    })),
    data: Buffer.from(instruction.data ?? new Uint8Array())
  });
}

export async function getAssociatedTokenAddress(mint: PublicKey, owner: PublicKey): Promise<PublicKey> {
  if (!PublicKey.isOnCurve(owner.toBytes())) throw new Error("Token owner must be an on-curve wallet address.");
  const [account] = await findAssociatedTokenPda({
    mint: address(mint.toBase58()), owner: address(owner.toBase58()), tokenProgram: TOKEN_PROGRAM_ADDRESS
  });
  return new PublicKey(account);
}

export function createAssociatedTokenAccountInstruction(payer: PublicKey, account: PublicKey, owner: PublicKey, mint: PublicKey): TransactionInstruction {
  return toWalletInstruction(getCreateAssociatedTokenInstruction({
    payer: createNoopSigner(address(payer.toBase58())), ata: address(account.toBase58()),
    owner: address(owner.toBase58()), mint: address(mint.toBase58())
  }));
}

export function createTransferCheckedInstruction(source: PublicKey, mint: PublicKey, destination: PublicKey, owner: PublicKey, amount: bigint, decimals: number): TransactionInstruction {
  return toWalletInstruction(getTransferCheckedInstruction({
    source: address(source.toBase58()), mint: address(mint.toBase58()), destination: address(destination.toBase58()),
    authority: createNoopSigner(address(owner.toBase58())), amount, decimals
  }));
}
