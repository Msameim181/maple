import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant, MapleInternalApi, OrganizationForbiddenError } from "@maple/domain/http"
import { Array as Arr, Effect } from "effect"
import { Env } from "@maple/backend/platform/Env"
import { oidcEnabled } from "@maple/backend/services/directory/live-access"
import { recordHttpAudit } from "@maple/backend/services/audit/AuditLogService"
import { OrganizationDeletionService } from "@maple/backend/services/org/OrganizationDeletionService"
import { OrganizationService } from "@maple/backend/services/org/OrganizationService"

export const HttpOrganizationsLive = HttpApiBuilder.group(MapleInternalApi, "organizations", (handlers) =>
	Effect.gen(function* () {
		const organizationDeletion = yield* OrganizationDeletionService
		const env = yield* Env

		return handlers.handle("delete", () =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				// Self-hosted OIDC: an org's database and directory are IT's (the directory's deleteOrg),
				// so an org admin's `organization:manage` must not purge the org from here.
				if (oidcEnabled(env) && !Arr.some(tenant.roles, (role) => role === "root")) {
					return yield* new OrganizationForbiddenError({
						message: "On this deployment, IT deletes organizations.",
					})
				}
				const deleted = yield* organizationDeletion.delete(tenant.orgId, tenant.permissions)
				// Recorded after the fact so a refused delete cannot leave an entry
				// claiming the org is gone. The entry outlives the org: the audit
				// log is never cascaded, which is the point of a trail. It names the
				// integrations whose access could not be ended at the vendor.
				yield* recordHttpAudit("organization.deleted", {
					metadata: { incompleteTeardowns: deleted.incompleteTeardowns ?? [] },
				})
				return deleted
			}),
		)
	}),
)

export const HttpOrganizationCreationLive = HttpApiBuilder.group(
	MapleInternalApi,
	"organizationCreation",
	(handlers) =>
		Effect.gen(function* () {
			const organizationService = yield* OrganizationService

			return handlers.handle("create", ({ payload }) =>
				Effect.gen(function* () {
					const { userId } = yield* CurrentTenant.CurrentUser
					return yield* organizationService.create(userId, payload.name, payload.region)
				}),
			)
		}),
)

export const HttpOrganizationRegionLive = HttpApiBuilder.group(
	MapleInternalApi,
	"organizationRegion",
	(handlers) =>
		Effect.gen(function* () {
			const organizationService = yield* OrganizationService

			return handlers.handle("choose", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const chosen = yield* organizationService.chooseRegion(
						tenant.orgId,
						tenant.permissions,
						payload.region,
					)
					yield* recordHttpAudit("organization.region_chosen")
					return chosen
				}),
			)
		}),
)
