import * as anchor from "@coral-xyz/anchor";
import {
    PublicKey,
    Keypair,
    LAMPORTS_PER_SOL,
    Commitment,
    Transaction,
    sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
    getAssociatedTokenAddressSync,
    approve,
} from "@solana/spl-token";
import { ComputeBudgetProgram } from "@solana/web3.js";
import { Tributary } from "../target/types/tributary";
import {
    IWallet,
    TributarySDK,
} from "../packages/sdk/src";
import { SurfpoolHelper, USDC_MINT } from "./surfpool-helpers";
import { sendAndConfirmWithRetry } from "./helpers/sendWithRetry";
import assert from "assert";
import { Buffer } from "buffer";
import { isProxy } from "util/types";
const ADMIN_KEYPAIR = [
    238, 31, 185, 140, 54, 107, 145, 78, 166, 97, 25, 234, 169, 89, 102, 11, 16,
    50, 119, 229, 213, 144, 251, 250, 231, 231, 38, 93, 42, 152, 13, 182, 86, 67,
    104, 166, 174, 90, 212, 150, 51, 38, 47, 161, 242, 15, 132, 164, 55, 200, 136,
    167, 125, 249, 228, 30, 132, 100, 67, 255, 185, 242, 47, 145,
];

describe("Emergency pause", () => {
    const provider = anchor.AnchorProvider.env();
    anchor.setProvider(provider);

    const program = anchor.workspace.tributary as anchor.Program<Tributary>;
    const wallet = provider.wallet as anchor.Wallet;

    let connection: any;

    // Common variables
    const admin = Keypair.fromSecretKey(Uint8Array.from(ADMIN_KEYPAIR));
    const user = Keypair.generate();
    const mintAuthority = Keypair.generate();
    const gatewayAuthority = Keypair.generate();
    const gatewayExecutionSigner = Keypair.generate();
    const feeRecipient = Keypair.generate();
    const recipient = Keypair.generate();

    let configPDA: PublicKey;
    let configBump: number;
    let tokenMint: PublicKey;
    let userTokenAccount: PublicKey;
    let gatewayPDA: PublicKey;
    let gatewayBump: number;
    let recipientTokenAccount: PublicKey;
    let userPaymentPDA: PublicKey;
    let userPaymentBump: number;
    let paymentPolicyPDA: PublicKey;
    let paymentPolicyBump: number;
    let paymentsDelegate: PublicKey;
    let sdk: TributarySDK;

    const GATEWAY_FEE_BPS = 100;

    // Surfpool cheatcode handle — set in beforeAll. Helpers below route funding
    // and token seeding through it instead of SystemProgram.transfer / mintTo.
    let surfpool: SurfpoolHelper;
    // ATA address → owner, populated by batchCreateATAs so batchMintTo can
    // resolve owners for Surfpool's owner-keyed setTokenAccount cheatcode.
    const ataOwnerMap = new Map<string, PublicKey>();

    async function fund(account: PublicKey, amount: number): Promise<void> {
        await surfpool.setAccount({
            publicKey: account,
            lamports: amount * LAMPORTS_PER_SOL,
        });
    }

    async function batchFund(pairs: [PublicKey, number][]): Promise<void> {
        for (const [account, amount] of pairs) {
            await surfpool.setAccount({
                publicKey: account,
                lamports: amount * LAMPORTS_PER_SOL,
            });
        }
    }

    // Surfpool's setTokenAccount is absolute (sets the amount field, creating
    // the ATA implicitly). To preserve mintTo's additive semantics we read the
    // current balance first, then set current + amount.
    async function creditTokenAccount(
        owner: PublicKey,
        amount: bigint,
        mint: PublicKey = tokenMint
    ): Promise<void> {
        const ata = getAssociatedTokenAddressSync(mint, owner);
        let current = 0n;
        try {
            const info = await connection.getTokenAccountBalance(ata);
            if (info.value) current = BigInt(info.value.amount);
        } catch {
            // ATA doesn't exist yet — setTokenAccount will create it.
        }
        await surfpool.setTokenAccount({
            owner,
            mint,
            amount: Number(current + amount),
        });
    }

    async function batchCreateATAs(
        ownerPublicKeys: PublicKey[]
    ): Promise<PublicKey[]> {
        const ataAddresses = ownerPublicKeys.map((owner) => {
            const ata = getAssociatedTokenAddressSync(tokenMint, owner);
            ataOwnerMap.set(ata.toBase58(), owner);
            return ata;
        });
        // Ensure zero-balance ATAs exist (later balance reads assume presence).
        for (const owner of ownerPublicKeys) {
            await surfpool.setTokenAccount({ owner, mint: tokenMint, amount: 0 });
        }
        return ataAddresses;
    }

    async function createUserPayment(user: Keypair, tokenMint: PublicKey, userPaymentPDA: PublicKey): Promise<void> {
        await sdk.updateWallet(user);

        const createUserPaymentIx = await sdk.createUserPayment(tokenMint);
        const tx = new Transaction().add(createUserPaymentIx);

        await sendAndConfirmTransaction(connection, tx, [user], {
            commitment: "processed" as Commitment,
        });

        const userPayment = await sdk.getUserPayment(userPaymentPDA);
        expect(userPayment!.owner).toEqual(user.publicKey);
    }

    async function createPaymentPolicy(user: Keypair, tokenMint: PublicKey, paymentPolicyPDA: PublicKey): Promise<void> {
        const amount = new anchor.BN(10000); // 0.01 token with 6 decimals
        const memo = new Uint8Array(64).fill(0);
        Buffer.from("test subscription").copy(memo);

        const paymentFrequency = { daily: {} };

        await sdk.updateWallet(user);

        const createPolicyIx = await sdk.getCreateSubscriptionPolicyInstruction(
            tokenMint,
            recipient.publicKey,
            gatewayPDA,
            amount,
            true,
            null,
            paymentFrequency,
            Array.from(memo),
            null // start_time
        );
        const tx = new Transaction().add(createPolicyIx);

        await sendAndConfirmTransaction(connection, tx, [user], {
            commitment: "processed" as Commitment,
        });

        const policyAccount = await sdk.getPaymentPolicy(paymentPolicyPDA);
        expect(policyAccount!.policyId).toBe(1);
    }

    async function resetConfigUnpaused(): Promise<void> {
        const desired = await sdk.getProgramConfig(configPDA);
        desired.admin = admin.publicKey;
        desired.feeRecipient = admin.publicKey;
        desired.protocolShareBps = 2000;
        desired.emergencyPause = false;
        desired.bump = configBump;
        const serialized = await program.coder.accounts.encode(
            "programConfig",
            desired
        );
        await surfpool.setAccount({
            publicKey: configPDA,
            data: serialized.toString("hex"),
        });
    }

    beforeAll(async () => {
        // Create Solana Kite connection
        connection = provider.connection;
        sdk = new TributarySDK(connection, wallet as IWallet);

        // Fail fast unless we're on a Surfpool mainnet-fork.
        surfpool = new SurfpoolHelper(connection);
        if (!(await surfpool.isSurfpool())) {
            throw new Error(
                "Not running against Surfpool. Start with: surfpool start --legacy-anchor-compatibility --no-tui"
            );
        }

        // Derive config PDA
        [configPDA, configBump] = PublicKey.findProgramAddressSync(
            [Buffer.from("config")],
            program.programId
        );

        await batchFund([
            [admin.publicKey, 10],
            [user.publicKey, 10],
            [mintAuthority.publicKey, 10],
            [gatewayAuthority.publicKey, 10],
            [feeRecipient.publicKey, 1],
            [gatewayExecutionSigner.publicKey, 10],
            [recipient.publicKey, 1],
        ]);

        // Use the mainnet-forked USDC mint directly — no createMint needed.
        tokenMint = USDC_MINT;

        // Fund the user's USDC ATA (Surfpool setTokenAccount creates it implicitly).
        userTokenAccount = getAssociatedTokenAddressSync(tokenMint, user.publicKey);
        await creditTokenAccount(user.publicKey, 1_000_000n); // 1 USDC

        // Derive gateway PDA
        [gatewayPDA, gatewayBump] = PublicKey.findProgramAddressSync(
            [Buffer.from("gateway"), gatewayAuthority.publicKey.toBuffer()],
            program.programId
        );

        // Derive user payment PDA
        [userPaymentPDA, userPaymentBump] = PublicKey.findProgramAddressSync(
            [
                Buffer.from("user_payment"),
                user.publicKey.toBuffer(),
                tokenMint.toBuffer(),
            ],
            program.programId
        );

        // Derive payment policy PDA
        const policyId = 1;
        [paymentPolicyPDA, paymentPolicyBump] = PublicKey.findProgramAddressSync(
            [
                Buffer.from("payment_policy"),
                userPaymentPDA.toBuffer(),
                new anchor.BN(policyId).toArrayLike(Buffer, "le", 4),
            ],
            program.programId
        );

        // Derive payments delegate PDA
        [paymentsDelegate] = PublicKey.findProgramAddressSync(
            [Buffer.from("payments")],
            program.programId
        );

        // Create recipient, fee recipient, and admin token accounts in one tx
        const [recipientATA] = await batchCreateATAs([
            recipient.publicKey,
            feeRecipient.publicKey,
            admin.publicKey,
        ]);
        recipientTokenAccount = recipientATA;

        expect(program.programId.toString()).toEqual(
            "TRibg8W8zmPHQqWtyAD1rEBRXEdyU13Mu6qX1Sg42tJ"
        );

        await resetConfigUnpaused();
        await sdk.updateWallet(admin);
        const createGatewayIx = await sdk.createPaymentGateway(
            gatewayAuthority.publicKey,
            250,
            0, // schedulerShareBps
            feeRecipient.publicKey,
            "pause test gateway",
            "https://example.com"
        );
        await sendAndConfirmTransaction(
            connection,
            new Transaction().add(createGatewayIx),
            [admin],
            { commitment: "processed" as Commitment }
        );

        await createUserPayment(user, tokenMint, userPaymentPDA);
        await createPaymentPolicy(user, tokenMint, paymentPolicyPDA);

        await approve(
            connection,
            user,
            userTokenAccount,
            paymentsDelegate,
            user,
            1_000_000
        );
    });

    test("Protocol starts unpaused", async () => {
        const config = await sdk.getProgramConfig(configPDA);
        expect(config!.emergencyPause).toBe(false);
    });

    test("Unauthorized signer cannot activate emergency pause", async () => {
        const impostor = Keypair.generate();
        await fund(impostor.publicKey, 1);

        await sdk.updateWallet(impostor);
        const ix = await sdk.setEmergencyPause(true);
        const tx = new Transaction().add(ix);

        await expect(
            sendAndConfirmTransaction(connection, tx, [impostor], {
                commitment: "processed" as Commitment,
            })
        ).rejects.toThrow(/Unauthorized/);

        const config = await sdk.getProgramConfig(configPDA);
        expect(config!.emergencyPause).toBe(false);
    });

    test("Admin can activate emergency pause", async () => {
        await sdk.updateWallet(admin);
        const ix = await sdk.setEmergencyPause(true);
        const tx = new Transaction().add(ix);
        await sendAndConfirmTransaction(connection, tx, [admin], {
            commitment: "processed" as Commitment,
        });

        const config = await sdk.getProgramConfig(configPDA);
        expect(config!.emergencyPause).toBe(true);
        // Other config fields must be untouched.
        expect(config!.admin).toEqual(admin.publicKey);
        expect(config!.protocolShareBps).toBe(2000);
    });

    test("While paused: execute_payment is rejected and no funds move", async () => {
        await sdk.updateWallet(gatewayAuthority);

        const [recipientBefore, userBefore, policyBefore] = await Promise.all([
            connection.getTokenAccountBalance(recipientTokenAccount),
            connection.getTokenAccountBalance(userTokenAccount),
            sdk.getPaymentPolicy(paymentPolicyPDA),
        ]);

        const executePaymentIxs = await sdk.executePayment(paymentPolicyPDA);
        const tx = new Transaction().add(...executePaymentIxs);

        await expect(sendAndConfirmTransaction(connection, tx, [gatewayAuthority], {
            commitment: "processed" as Commitment,
        })
        ).rejects.toThrow(/ConstraintRaw|ProgramPaused|Program is paused/);

        const [recipientAfter, userAfter, policyAfter] = await Promise.all([
            connection.getTokenAccountBalance(recipientTokenAccount),
            connection.getTokenAccountBalance(userTokenAccount),
            sdk.getPaymentPolicy(paymentPolicyPDA),
        ]);
        expect(recipientAfter.value.amount).toBe(recipientBefore.value.amount);
        expect(userAfter.value.amount).toBe(userBefore.value.amount);
        expect(policyAfter!.paymentCount).toBe(policyBefore!.paymentCount);
    });

    test("While paused: one-time transfer is rejected", async () => {
        await sdk.updateWallet(user);

        const [initialUserBalance, initialRecipientBalance] = await Promise.all([
            connection.getTokenAccountBalance(userTokenAccount),
            connection.getTokenAccountBalance(recipientTokenAccount),
        ]);

        const transferAmount = new anchor.BN(500000);

        const instructions = await sdk.transfer(
            tokenMint,
            recipient.publicKey,
            gatewayPDA,
            transferAmount,
            "one-time payment #12345"
        );

        const tx = new Transaction().add(...instructions);
        await expect(sendAndConfirmTransaction(connection, tx, [user], {
            commitment: "processed" as Commitment,
        })
        ).rejects.toThrow(/ConstraintRaw|ProgramPaused|Program is paused/);

        const [finalUserBalance, finalRecipientBalance] = await Promise.all([
            connection.getTokenAccountBalance(userTokenAccount),
            connection.getTokenAccountBalance(recipientTokenAccount),
        ]);

        expect(finalRecipientBalance.value.amount).toBe(initialRecipientBalance.value.amount);
        expect(finalUserBalance.value.amount).toBe(initialUserBalance.value.amount);
    });

    test("While paused: create_payment_gateway is rejected", async () => {
        const newAuthority = Keypair.generate();
        const newFeeRecipient = Keypair.generate();
        await batchFund([
            [newAuthority.publicKey, 1],
            [newFeeRecipient.publicKey, 1],
        ]);
        const newGatewayPDA = sdk.getGatewayPda(newAuthority.publicKey).address;

        // Sanity: the PDA is free before we try.
        expect(await connection.getAccountInfo(newGatewayPDA)).toBeNull();

        // Update SDK to use admin wallet
        await sdk.updateWallet(admin);

        const createGatewayIx = await sdk.createPaymentGateway(
            newAuthority.publicKey,
            GATEWAY_FEE_BPS,
            0,
            newFeeRecipient.publicKey,
            "custom gateway",
            "https://example.com"
        );
        const tx = new Transaction().add(createGatewayIx);

        await expect(sendAndConfirmTransaction(connection, tx, [admin], {
            commitment: "processed" as Commitment,
        })).rejects.toThrow(/ConstraintRaw|ProgramPaused|Program is paused/);

        const gatewayAccount = await sdk.getPaymentGateway(newGatewayPDA);
        expect(gatewayAccount).toBeNull();
    });

    test("While paused: create_subscription policy is rejected", async () => {
        await sdk.updateWallet(user);

        const before = await sdk.getUserPayment(userPaymentPDA);
        const countBefore = before!.createdPoliciesCount;

        const memo = new Uint8Array(64).fill(0);
        Buffer.from("paused create").copy(memo);

        const ix = await sdk.getCreateSubscriptionPolicyInstruction(
            tokenMint,
            recipient.publicKey,
            gatewayPDA,
            new anchor.BN(1000),
            true,
            null,
            { daily: {} },
            Array.from(memo),
            null // start_time
        );

        await expect(
            sendAndConfirmTransaction(connection, new Transaction().add(ix), [user], {
                commitment: "processed" as Commitment,
            })
        ).rejects.toThrow(/ProgramPaused|Program is paused|ConstraintRaw/);

        // No new policy was created.
        const after = await sdk.getUserPayment(userPaymentPDA);
        expect(after!.createdPoliciesCount).toBe(countBefore);
    });

    test("While paused: owner cannot change policy status", async () => {
        await sdk.updateWallet(user);

        const policyBefore = await sdk.getPaymentPolicy(paymentPolicyPDA);
        expect(policyBefore!.status).toEqual({ active: {} });

        const pauseIx = await sdk.changePaymentPolicyStatus(tokenMint, 1, {
            paused: {},
        });
        await expect(
            sendAndConfirmTransaction(connection, new Transaction().add(pauseIx), [user], {
                commitment: "processed" as Commitment,
            })
        ).rejects.toThrow(/ProgramPaused|Program is paused/);

        // Status must be unchanged.
        const policyAfter = await sdk.getPaymentPolicy(paymentPolicyPDA);
        expect(policyAfter!.status).toEqual({ active: {} });
    });

    test("Admin can deactivate emergency pause", async () => {
        await sdk.updateWallet(admin);
        const ix = await sdk.setEmergencyPause(false);
        await sendAndConfirmTransaction(connection, new Transaction().add(ix), [admin], {
            commitment: "processed" as Commitment,
        });

        const config = await sdk.getProgramConfig(configPDA);
        expect(config!.emergencyPause).toBe(false);
        expect(config!.admin).toEqual(admin.publicKey);
    });

    test("After unpause: execute_payment succeeds again", async () => {
        await sdk.updateWallet(gatewayAuthority);

        const [recipientBefore, userBefore] = await Promise.all([
            connection.getTokenAccountBalance(recipientTokenAccount),
            connection.getTokenAccountBalance(userTokenAccount),
        ]);

        const ixs = await sdk.executePayment(paymentPolicyPDA);
        await sendAndConfirmTransaction(
            connection,
            new Transaction()
                .add(ComputeBudgetProgram.setComputeUnitLimit({ units: 300000 }))
                .add(...ixs),
            [gatewayAuthority],
            { commitment: "processed" as Commitment }
        );

        const [recipientAfter, userAfter] = await Promise.all([
            connection.getTokenAccountBalance(recipientTokenAccount),
            connection.getTokenAccountBalance(userTokenAccount),
        ]);
        expect(BigInt(recipientAfter.value.amount)).toBeGreaterThan(
            BigInt(recipientBefore.value.amount)
        );
        expect(BigInt(userAfter.value.amount)).toBeLessThan(
            BigInt(userBefore.value.amount)
        );

        const policy = await sdk.getPaymentPolicy(paymentPolicyPDA);
        expect(policy!.paymentCount).toBe(1);
        expect(policy!.totalPaid.toNumber()).toBe(10000);
    });
});