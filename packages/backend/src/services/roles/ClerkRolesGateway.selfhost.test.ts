import { assert, describe, it } from "@effect/vitest"
import { afterEach } from "vitest"
import { OrgId, UserId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { ConfigProvider, Effect, Layer, Schema } from "effect"
import { Env } from "@maple/backend/platform/Env"
import { MembershipRevocationService } from "@maple/backend/services/auth/MembershipRevocationService"
import { cleanupTestDbs, createTestDb, executeSql } from "@maple/backend/testing/test-pglite"
import { ClerkRolesGateway } from "./ClerkRolesGateway"
import { RolesService } from "./RolesService"
import { RoleWriteLock } from "./RoleWriteLock"

const ORG = Schema.decodeSync(OrgId)("acme")
const tenant = { orgId: ORG, userId: Schema.decodeSync(UserId)("alice-sub") }

const selfHosted = ConfigProvider.layer(
	ConfigProvider.fromUnknown({
		TINYBIRD_HOST: "http://unused.invalid",
		TINYBIRD_TOKEN: "unused",
		MAPLE_AUTH_MODE: "self_hosted",
		MAPLE_ROOT_PASSWORD: "test-root-password-0123456789",
		MAPLE_DEFAULT_ORG_ID: "default",
		MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64"),
		MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
	}),
)

const trackedDbs: Parameters<typeof cleanupTestDbs>[0] = []
afterEach(() => cleanupTestDbs(trackedDbs))

describe("RolesService.directory without Clerk", () => {
	it.effect("lists the self-hosted directory's members of the org, with their grants", () => {
		const testDb = createTestDb(trackedDbs)
		const layer = Layer.effect(RolesService, RolesService.make).pipe(
			Layer.provide(
				Layer.mergeAll(
					ClerkRolesGateway.layer.pipe(
						Layer.provide(Layer.mergeAll(Env.layer.pipe(Layer.provide(selfHosted)), testDb.layer)),
					),
					Layer.mock(MembershipRevocationService)({}),
					Layer.succeed(RoleWriteLock, { withLock: (_orgId, effect) => effect }),
				),
			),
		)
		return Effect.gen(function* () {
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO directory_users (id, email, email_verified, name, created_at) VALUES
						('alice-sub', 'alice@acme.test', true, 'Alice Ng', now()),
						('bob-sub', 'bob@acme.test', true, NULL, now()),
						('eve-sub', 'eve@other.test', true, 'Eve', now())`,
				),
			)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO directory_members (org_id, user_id, role, created_at) VALUES
						('acme', 'alice-sub', 'org:admin', now()),
						('acme', 'bob-sub', 'org:member', now() + interval '1 second'),
						('other', 'eve-sub', 'org:admin', now())`,
				),
			)
			const { members } = yield* (yield* RolesService).directory(tenant)
			assert.deepStrictEqual(
				members.map((member) => [member.userId, member.name, member.identifier]),
				[
					["alice-sub", "Alice Ng", "alice@acme.test"],
					["bob-sub", null, "bob@acme.test"],
				],
			)
			const [alice, bob] = members
			assert.deepStrictEqual([...alice!.permissions], [...Policy.grantsOf(["org:admin"])])
			assert.deepStrictEqual([...bob!.permissions], [...Policy.grantsOf(["org:member"])])
		}).pipe(Effect.provide(layer))
	})
})

