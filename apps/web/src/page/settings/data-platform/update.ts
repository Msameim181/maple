import {
	type OrgClickHouseSettingsResponse,
	OrgClickHouseSettingsUpsertRequest,
	OrgRetentionUpsertRequest,
} from "@maple/domain/http"
import { snapTimestamp } from "@maple/web-data/lib/time-range"
import { getServiceUsage } from "@maple/web-data/warehouse/service-usage"
import { Duration, Effect, Option, Result, Schema, Array as Arr, String as Str } from "effect"
import { AsyncData, Command } from "foldkit"
import { settleTo } from "@maple/views/data/load-failure"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import * as Dialog from "@maple/views/ui/dialog"
import { PageOutMessage, type PageReturn } from "../../contract"
import { revisitData } from "../kit/revisit"
import { type ConnectionDraft, Message, type Model } from "./model"

type Return = PageReturn<Model, Message>

/** "Total in the DB": fixed bounds keep the key stable and cover all stored data. */
const ALL_TIME = {
	startTime: snapTimestamp("2000-01-01 00:00:00"),
	// Both bounds snap to 15 s, and the request carries the snapped values.
	endTime: snapTimestamp("2099-12-31 23:59:59"),
}

const FetchSettings = Command.define("FetchOrgClickHouseSettings", {
	messages: [Message.CompletedFetchSettings],
	execute: Effect.flatMap(MapleInternalApiClient, (client) => client.orgClickHouseSettings.get()).pipe(
		settleTo((result) => Message.CompletedFetchSettings({ result })),
	),
})

const FetchDiff = Command.define("FetchOrgClickHouseSchemaDiff", {
	messages: [Message.CompletedFetchDiff],
	execute: Effect.flatMap(MapleInternalApiClient, (client) =>
		client.orgClickHouseSettings.schemaDiff(),
	).pipe(settleTo((result) => Message.CompletedFetchDiff({ result }))),
})

const FetchApplyStatus = Command.define("FetchOrgClickHouseApplyStatus", {
	args: { sequence: Schema.Number },
	messages: [Message.CompletedFetchApplyStatus],
	execute: ({ sequence }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.orgClickHouseSettings.applySchemaStatus(),
		).pipe(settleTo((result) => Message.CompletedFetchApplyStatus({ sequence, result }))),
})

const FetchUsage = Command.define("FetchDataPlatformUsage", {
	messages: [Message.CompletedFetchUsage],
	execute: getServiceUsage({ data: ALL_TIME }).pipe(
		Effect.map((response) =>
			Arr.reduce(response.data, { logs: 0, traces: 0, metrics: 0, dataSize: 0 }, (acc, service) => ({
				logs: acc.logs + service.totalLogs,
				traces: acc.traces + service.totalTraces,
				metrics: acc.metrics + service.totalMetrics,
				dataSize: acc.dataSize + service.dataSizeBytes,
			})),
		),
		settleTo((result) => Message.CompletedFetchUsage({ result })),
	),
})

const FetchRetention = Command.define("FetchOrgRetention", {
	messages: [Message.CompletedFetchRetention],
	execute: Effect.flatMap(MapleInternalApiClient, (client) => client.orgClickHouseSettings.getRetention()).pipe(
		settleTo((result) => Message.CompletedFetchRetention({ result })),
	),
})

const FetchStorage = Command.define("FetchOrgStorage", {
	messages: [Message.CompletedFetchStorage],
	execute: Effect.flatMap(MapleInternalApiClient, (client) => client.orgClickHouseSettings.getStorage()).pipe(
		settleTo((result) => Message.CompletedFetchStorage({ result })),
	),
})

const SaveRetention = Command.define("SaveOrgRetention", {
	args: { maxAgeDays: Schema.NullOr(Schema.Number), maxBytes: Schema.NullOr(Schema.Number) },
	messages: [Message.CompletedSaveRetention],
	execute: ({ maxAgeDays, maxBytes }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.orgClickHouseSettings.setRetention({
				payload: new OrgRetentionUpsertRequest({ maxAgeDays, maxBytes }),
			}),
		).pipe(settleTo((result) => Message.CompletedSaveRetention({ result }))),
})

const SaveConnection = Command.define("SaveOrgClickHouseConnection", {
	args: { request: OrgClickHouseSettingsUpsertRequest },
	messages: [Message.CompletedSave],
	execute: ({ request }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.orgClickHouseSettings.upsert({ payload: request }),
		).pipe(settleTo((result) => Message.CompletedSave({ result }))),
})

const Disconnect = Command.define("DisconnectOrgClickHouse", {
	messages: [Message.CompletedDisconnect],
	execute: Effect.flatMap(MapleInternalApiClient, (client) => client.orgClickHouseSettings.delete()).pipe(
		Effect.asVoid,
		settleTo((result) => Message.CompletedDisconnect({ result })),
	),
})

const ApplySchema = Command.define("ApplyOrgClickHouseSchema", {
	messages: [Message.CompletedApply],
	execute: Effect.flatMap(MapleInternalApiClient, (client) =>
		client.orgClickHouseSettings.applySchema(),
	).pipe(settleTo((result) => Message.CompletedApply({ result }))),
})

/** The button stays busy until the status poll reports the run. */
const WaitStartingHandoff = Command.define("WaitSchemaApplyHandoff", {
	messages: [Message.ElapsedStartingHandoff],
	execute: Effect.as(Effect.sleep(Duration.millis(1500)), Message.ElapsedStartingHandoff()),
})

export const init = (): Return => ({
	model: {
		settings: AsyncData.Loading(),
		diff: AsyncData.Loading(),
		applyStatus: AsyncData.Idle(),
		applyStatusSent: 0,
		applyStatusAnswered: 0,
		usage: AsyncData.Loading(),
		retention: AsyncData.Loading(),
		storage: AsyncData.Loading(),
		retentionDraft: null,
		maxGbDraft: null,
		isSavingRetention: false,
		draft: null,
		committedOver: null,
		password: "",
		isSaving: false,
		isDisconnecting: false,
		disconnectDialog: Dialog.init("data-platform-disconnect", "alert-dialog"),
		applyDialog: Dialog.init("data-platform-apply", "alert-dialog"),
		isStarting: false,
		showUpToDate: false,
		collapsedDrift: [],
	},
	commands: [FetchSettings(), FetchDiff(), FetchUsage(), FetchRetention(), FetchStorage()],
})

const toast = (type: "default" | "success" | "error" | "info", title: string, description = "") =>
	PageOutMessage.RequestedToast({ type, title, description })

const refresh = <A, E>(data: AsyncData.AsyncData<A, E>) =>
	Option.getOrElse(AsyncData.revalidate(data), () => data)

export const savedDraftOf = (settings: OrgClickHouseSettingsResponse): ConnectionDraft => ({
	url: settings.chUrl ?? "",
	user: settings.chUser ?? "default",
	database: settings.chDatabase ?? "default",
})

const sameDraft = (a: ConnectionDraft, b: ConnectionDraft) =>
	a.url === b.url && a.user === b.user && a.database === b.database

export const draftOf = (model: Model): ConnectionDraft =>
	model.draft ??
	AsyncData.getOrElse(AsyncData.map(model.settings, savedDraftOf), () => ({
		url: "",
		user: "default",
		database: "default",
	}))

/** The days field as the API takes it: blank keeps the shipped TTLs (`null`); anything but 1-3650 is invalid. */
export const retentionDaysOf = (model: Model): number | null | "invalid" => {
	const text = Str.trim(
		model.retentionDraft ??
			AsyncData.getOrElse(
				AsyncData.map(model.retention, (r) => (r.maxAgeDays === null ? "" : String(r.maxAgeDays))),
				() => "",
			),
	)
	if (text === "") return null
	const days = Number(text)
	return Number.isInteger(days) && days >= 1 && days <= 3650 ? days : "invalid"
}

/** Decimal bytes per GB, matching how the panel formats sizes. */
export const BYTES_PER_GB = 1_000_000_000

/** The max-storage field as the API takes it: blank means no cap (`null`); anything not a positive size is invalid. */
export const maxBytesOf = (model: Model): number | null | "invalid" => {
	const text = Str.trim(
		model.maxGbDraft ??
			AsyncData.getOrElse(
				AsyncData.map(model.retention, (r) => (r.maxBytes === null ? "" : String(r.maxBytes / BYTES_PER_GB))),
				() => "",
			),
	)
	if (text === "") return null
	const bytes = Math.round(Number(text) * BYTES_PER_GB)
	return Number.isSafeInteger(bytes) && bytes >= 1 ? bytes : "invalid"
}

/** Retention is admin-only; a forbidden read hides the whole panel. */
export const isRetentionHidden = (model: Model): boolean =>
	AsyncData.matchData(model.retention, {
		onEmpty: () => false,
		onFailure: (failure) => failure.code === "clickhouse_settings_forbidden",
		onData: () => false,
	})

const isRunActive = (model: Model) =>
	AsyncData.getOrElse(
		AsyncData.map(
			model.applyStatus,
			(status) => status.status === "queued" || status.status === "running",
		),
		() => false,
	)

const liftDialog =
	(field: "disconnectDialog" | "applyDialog", wrap: (message: Dialog.Message) => Message) =>
	(model: Model, step: ReturnType<typeof Dialog.update>): Return => ({
		model: { ...model, [field]: step.model },
		commands: Command.mapMessages(step.commands ?? [], wrap),
	})
const liftDisconnect = liftDialog("disconnectDialog", (message) =>
	Message.GotDisconnectDialogMessage({ message }),
)
const liftApply = liftDialog("applyDialog", (message) => Message.GotApplyDialogMessage({ message }))

/** One more apply-status read, numbered so its answer can be ordered against the others. */
const fetchApplyStatus = (model: Model): Return => {
	const sequence = model.applyStatusSent + 1
	return { model: { ...model, applyStatusSent: sequence }, commands: [FetchApplyStatus({ sequence })] }
}

const refreshConnection = (model: Model): Return => ({
	model: { ...model, settings: refresh(model.settings), diff: refresh(model.diff) },
	commands: [FetchSettings(), FetchDiff()],
})

const withCommands = (step: Return, commands: ReadonlyArray<Return["commands"]>): Return => ({
	...step,
	commands: [...(step.commands ?? []), ...Arr.flatMap(commands, (list) => list ?? [])],
})

/** Back on the tab: the connection, drift and usage stay up while they load again. */
export const revisit = (model: Model): Return => {
	const settings = revisitData(model.settings, FetchSettings)
	const diff = revisitData(model.diff, FetchDiff)
	const usage = revisitData(model.usage, FetchUsage)
	const retention = revisitData(model.retention, FetchRetention)
	const storage = revisitData(model.storage, FetchStorage)
	// The apply poll only runs on the open tab: a run left in progress reads its status now.
	const next = {
		...model,
		settings: settings.data,
		diff: diff.data,
		usage: usage.data,
		retention: retention.data,
		storage: storage.data,
	}
	const applyStatus = AsyncData.isIdle(model.applyStatus) ? { model: next } : fetchApplyStatus(next)
	return {
		model: applyStatus.model,
		commands: [
			...settings.commands,
			...diff.commands,
			...usage.commands,
			...retention.commands,
			...storage.commands,
			...(applyStatus.commands ?? []),
		],
	}
}

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		CompletedFetchSettings: ({ result }) => {
			const settings = AsyncData.settle(model.settings, result)
			const fetched = Option.getOrNull(Option.map(AsyncData.getData(settings), savedDraftOf))
			// Committed edits go once the saved value moves off its base or reaches them.
			const isSettled =
				model.committedOver !== null &&
				fetched !== null &&
				(!sameDraft(fetched, model.committedOver) ||
					(model.draft !== null && sameDraft(fetched, model.draft)))
			const next: Model = isSettled
				? { ...model, settings, draft: null, committedOver: null }
				: { ...model, settings }
			const isConfigured = AsyncData.getOrElse(
				AsyncData.map(settings, (doc) => doc.configured),
				() => false,
			)
			// The first configured answer starts the apply status read.
			return isConfigured && AsyncData.isIdle(model.applyStatus)
				? fetchApplyStatus({ ...next, applyStatus: AsyncData.Loading() })
				: { model: next }
		},
		CompletedFetchDiff: ({ result }) => ({
			model: { ...model, diff: AsyncData.settle(model.diff, result) },
		}),
		CompletedFetchApplyStatus: ({ sequence, result }) => {
			// A late "running" after a newer "succeeded" would restart the poll and toast again.
			if (sequence <= model.applyStatusAnswered) return { model }
			const previous = AsyncData.getOrElse(model.applyStatus, () => null)
			const applyStatus = AsyncData.settle(model.applyStatus, result)
			const next = { ...model, applyStatus, applyStatusAnswered: sequence }
			const wasRunning =
				previous !== null && (previous.status === "queued" || previous.status === "running")
			const current = AsyncData.getOrElse(applyStatus, () => null)
			if (!wasRunning || current === null) return { model: next }
			if (current.status === "succeeded")
				return { ...refreshConnection(next), outMessage: toast("success", "Schema applied") }
			if (current.status === "failed")
				return {
					model: next,
					outMessage: toast("error", "Schema apply failed", current.errorMessage ?? ""),
				}
			return { model: next }
		},
		CompletedFetchUsage: ({ result }) => ({
			model: { ...model, usage: AsyncData.settle(model.usage, result) },
		}),
		CompletedFetchRetention: ({ result }) => ({
			model: { ...model, retention: AsyncData.settle(model.retention, result) },
		}),
		CompletedFetchStorage: ({ result }) => ({
			model: { ...model, storage: AsyncData.settle(model.storage, result) },
		}),
		ChangedRetentionDays: ({ value }) => ({ model: { ...model, retentionDraft: value } }),
		ChangedMaxGb: ({ value }) => ({ model: { ...model, maxGbDraft: value } }),
		ClickedSaveRetention: () => {
			if (model.isSavingRetention) return { model }
			const days = retentionDaysOf(model)
			const maxBytes = maxBytesOf(model)
			if (days === "invalid" || maxBytes === "invalid") return { model }
			return {
				model: { ...model, isSavingRetention: true },
				commands: [SaveRetention({ maxAgeDays: days, maxBytes })],
			}
		},
		CompletedSaveRetention: ({ result }) =>
			Result.match(result, {
				onSuccess: (saved) => ({
					model: {
						...model,
						isSavingRetention: false,
						retentionDraft: null,
						maxGbDraft: null,
						retention: AsyncData.settle(model.retention, Result.succeed(saved)),
					},
					outMessage: toast("success", "Retention saved"),
				}),
				onFailure: (error) => ({
					model: { ...model, isSavingRetention: false },
					outMessage: toast("error", "Couldn't save retention", error.message),
				}),
			}),
		ChangedConnection: ({ field, value }) => ({
			model: { ...model, draft: { ...draftOf(model), [field]: value }, committedOver: null },
		}),
		ChangedPassword: ({ value }) => ({ model: { ...model, password: value } }),
		ClickedSave: () => {
			if (model.isSaving || model.isDisconnecting) return { model }
			const draft = draftOf(model)
			const sent = {
				url: Str.trim(draft.url),
				user: Str.trim(draft.user),
				database: Str.trim(draft.database),
			}
			const request = new OrgClickHouseSettingsUpsertRequest({
				...sent,
				...(model.password !== "" && { password: model.password }),
			})
			return { model: { ...model, isSaving: true, draft }, commands: [SaveConnection({ request })] }
		},
		CompletedSave: ({ result }) =>
			Result.match(result, {
				onSuccess: () => {
					const base = AsyncData.getOrElse(AsyncData.map(model.settings, savedDraftOf), () =>
						draftOf(model),
					)
					const draft = draftOf(model)
					const committed = {
						...model,
						isSaving: false,
						password: "",
						committedOver: base,
						draft: {
							url: Str.trim(draft.url),
							user: Str.trim(draft.user),
							database: Str.trim(draft.database),
						},
					}
					return {
						...refreshConnection(committed),
						outMessage: toast("success", "Connection saved and tested"),
					}
				},
				onFailure: (error) => ({
					model: { ...model, isSaving: false },
					outMessage: toast("error", "Connection test failed", error.message),
				}),
			}),
		ClickedDisconnect: () => liftDisconnect(model, Dialog.open(model.disconnectDialog)),
		GotDisconnectDialogMessage: ({ message: child }) =>
			model.isDisconnecting && Dialog.isDismissal(child)
				? { model }
				: liftDisconnect(model, Dialog.update(model.disconnectDialog, child)),
		ClickedConfirmDisconnect: () =>
			model.isDisconnecting
				? { model }
				: { model: { ...model, isDisconnecting: true }, commands: [Disconnect()] },
		CompletedDisconnect: ({ result }) => {
			const closed = liftDisconnect(
				{ ...model, isDisconnecting: false },
				Dialog.close(model.disconnectDialog),
			)
			return Result.match(result, {
				onSuccess: () => ({
					...withCommands(
						refreshConnection({
							...closed.model,
							password: "",
							draft: null,
							committedOver: null,
						}),
						[closed.commands],
					),
					outMessage: toast("success", "Disconnected"),
				}),
				onFailure: (error) => ({
					...closed,
					outMessage: toast("error", "Couldn't disconnect", error.message),
				}),
			})
		},
		ClickedRefreshDiff: () => ({
			model: { ...model, diff: refresh(model.diff) },
			commands: [FetchDiff()],
		}),
		ToggledUpToDate: () => ({ model: { ...model, showUpToDate: !model.showUpToDate } }),
		ToggledDrift: ({ name }) => ({
			model: {
				...model,
				collapsedDrift: model.collapsedDrift.includes(name)
					? Arr.filter(model.collapsedDrift, (entry) => entry !== name)
					: [...model.collapsedDrift, name],
			},
		}),
		ClickedReviewApply: () => liftApply(model, Dialog.open(model.applyDialog)),
		GotApplyDialogMessage: ({ message: child }) =>
			// Dismissal waits for the start; the close transition (fired while starting) still runs.
			model.isStarting && child._tag !== "GotAnimationMessage"
				? { model }
				: liftApply(model, Dialog.update(model.applyDialog, child)),
		ClickedConfirmApply: () => {
			if (model.isStarting || isRunActive(model)) return { model }
			const closed = liftApply({ ...model, isStarting: true }, Dialog.close(model.applyDialog))
			return withCommands(closed, [[ApplySchema()]])
		},
		CompletedApply: ({ result }) =>
			Result.match(result, {
				onSuccess: (started) => ({
					...withCommands(fetchApplyStatus({ ...model, applyStatus: refresh(model.applyStatus) }), [
						[WaitStartingHandoff()],
					]),
					outMessage:
						started.status === "already_running"
							? toast("info", "A schema apply is already in progress")
							: toast("default", "Schema apply started"),
				}),
				onFailure: (error) => ({
					model: { ...model, isStarting: false },
					outMessage: toast("error", "Couldn't start schema apply", error.message),
				}),
			}),
		ElapsedStartingHandoff: () => ({ model: { ...model, isStarting: false } }),
		// A tick while a read is still out waits for it rather than racing it.
		TickedApplyPoll: () =>
			model.applyStatusSent > model.applyStatusAnswered ? { model } : fetchApplyStatus(model),
	})

export { isRunActive }
