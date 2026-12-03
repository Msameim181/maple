import * as Policy from "@maple/domain/policy"
import { describe, expect, it } from "@effect/vitest"
import {
	ApiSchemaErrors,
	ApiUnexpectedErrors,
	CurrentTenant,
	OrganizationsApiGroup,
	OrgId,
	RoleName,
	UserId,
} from "@maple/domain/http"
import { ConfigProvider, Context, Effect, Layer, Schema } from "effect"
import { HttpRouter } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { ApiErrorBoundaryLive } from "@maple/backend/http/error-boundary"
import { Env } from "@maple/backend/platform/Env"
import { OrganizationDeletionService } from "@maple/backend/services/org/OrganizationDeletionService"
import { HttpOrganizationsLive } from "./organizations.http"

class OrganizationsOnlyApi extends HttpApi.make("MapleInternalApi")
	.add(OrganizationsApiGroup)
	.middleware(ApiSchemaErrors)
	.middleware(ApiUnexpectedErrors) {}

const OIDC = { MAPLE_OIDC_TOKEN_URL: "http://keycloak.test/token", MAPLE_OIDC_CLIENT_ID: "maple-web" }

/** Whether `DELETE /internal/organizations` reaches the deletion service for a caller with `role`. */
const reachesDeletion = async (role: string, extraEnv: Record<string, string>) => {
	let reached = false
	const asRole = Schema.decodeSync(RoleName)(role)
	const authorization = Layer.succeed(
		CurrentTenant.SessionAuthorization,
		CurrentTenant.SessionAuthorization.of({
			bearer: (httpEffect) =>
				Effect.provideService(
					httpEffect,
					CurrentTenant.Context,
					new CurrentTenant.TenantSchema({
						orgId: Schema.decodeSync(OrgId)("acme"),
						userId: Schema.decodeSync(UserId)("alice"),
						roles: [asRole],
						permissions: Policy.grantsOf([asRole]),
						authMode: "self_hosted",
					}),
				),
		}),
	)
	const env = Env.layer.pipe(
		Layer.provide(
			ConfigProvider.layer(
				ConfigProvider.fromUnknown({
					PORT: "3472",
					TINYBIRD_HOST: "https://api.tinybird.co",
					TINYBIRD_TOKEN: "test-token",
					MAPLE_AUTH_MODE: "self_hosted",
					MAPLE_ROOT_PASSWORD: "test-root-password",
					MAPLE_DEFAULT_ORG_ID: "default",
					MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString("base64"),
					MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "lookup-key",
					...extraEnv,
				}),
			),
		),
	)
	// The guard runs before the service; a reached call ends the request (here as a 500).
	const deletion = Layer.succeed(OrganizationDeletionService)({
		delete: () =>
			Effect.sync(() => {
				reached = true
			}).pipe(Effect.andThen(Effect.die("stub"))),
	})
	const routes = HttpApiBuilder.layer(OrganizationsOnlyApi).pipe(
		Layer.provide(HttpOrganizationsLive),
		Layer.provide(ApiErrorBoundaryLive),
		Layer.provideMerge(authorization),
		Layer.provide(Layer.mergeAll(deletion, env)),
	)
	const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true })
	try {
		const response = await handler(
			new Request("http://maple.test/internal/organizations", {
				method: "DELETE",
				headers: { authorization: "Bearer test-token" },
			}),
			Context.empty() as never,
		)
		return { reached, status: response.status }
	} finally {
		await dispose()
	}
}

describe("DELETE /internal/organizations", () => {
	it("with the OIDC directory, refuses an org admin with 403 and lets IT (root) through", async () => {
		expect(await reachesDeletion("org:admin", OIDC)).toEqual({ reached: false, status: 403 })
		expect((await reachesDeletion("root", OIDC)).reached).toBe(true)
	})

	it("without the directory, an org admin may still delete", async () => {
		expect((await reachesDeletion("org:admin", {})).reached).toBe(true)
	})
})
