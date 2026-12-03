import * as Policy from "@maple/domain/policy"

type Grants = Readonly<{ grants: ReadonlyArray<Policy.Permission> }>

/** The viewer may move, claim, rate, merge, link and comment on issues (`error_issues:triage`). */
export const canTriageIssues = (model: Grants): boolean => Policy.can(model.grants, "error_issues:triage")
