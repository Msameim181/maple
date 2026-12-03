import * as Policy from "@maple/domain/policy"
import { isClerkAuthEnabled } from "../../../platform/auth-mode"
import { Array as Arr, Option } from "effect"

/** One role's row in the "What can each role do?" dialog. */
export type RoleScope = Readonly<{
	role: Policy.BuiltInRole["role"]
	label: string
	/** One sentence, hand-written in the policy. */
	summary: string
	/** What this role adds over the one below, generated from the role's permission list. */
	adds: ReadonlyArray<string>
}>

/** Each assignable role with the permissions it holds beyond the role below it (roles nest, lowest first). */
// The self-hosted directory has no analyst role yet, so only Clerk lists it (as the members select does).
const offered = Arr.filter(Policy.builtInRoles, (entry) => isClerkAuthEnabled || entry.role !== "analyst")

export const roleScopes: ReadonlyArray<RoleScope> = Arr.map(offered, (entry, index) => {
	const lower = offered[index - 1]?.permissions ?? []
	return {
		role: entry.role,
		label: entry.label,
		summary: entry.summary,
		adds: Arr.map(
			Arr.filter(entry.permissions, (permission) => !Arr.contains(lower, permission)),
			(permission) => Policy.permissions[permission].label,
		),
	}
})

/** The summary shown under a role in a select, by its Clerk key. */
export const summaryOfRoleKey = (key: string): string =>
	Option.match(
		Arr.findFirst(Policy.builtInRoles, (entry) => entry.clerkKey === key),
		{ onNone: () => "", onSome: (entry) => entry.summary },
	)
