import os from "node:os";
import { EventEmitter } from "node:events";
import type { NodeAPI, NodeDef, NodeMessageInFlow } from "@node-red/registry";
import {
	type Context,
	context,
	defaultTextMapGetter,
	defaultTextMapSetter,
	type Histogram,
	isSpanContextValid,
	metrics,
	type Span,
	type SpanContext,
	SpanKind,
	SpanStatusCode,
	type Tracer,
	trace,
} from "@opentelemetry/api";
import { type Logger, logs, SeverityNumber } from "@opentelemetry/api-logs";
import {
	CompositePropagator,
	W3CBaggagePropagator,
	W3CTraceContextPropagator,
} from "@opentelemetry/core";
import { B3InjectEncoding, B3Propagator } from "@opentelemetry/propagator-b3";
import { JaegerPropagator } from "@opentelemetry/propagator-jaeger";
import {
	resourceFromAttributes,
	type Resource,
} from "@opentelemetry/resources";
import {
	BatchLogRecordProcessor,
	LoggerProvider,
} from "@opentelemetry/sdk-logs";
import {
	MeterProvider,
	PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import {
	BasicTracerProvider,
	BatchSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import {
	ATTR_CODE_FUNCTION_NAME,
	ATTR_CLIENT_ADDRESS,
	ATTR_HTTP_REQUEST_HEADER,
	ATTR_HTTP_REQUEST_METHOD,
	ATTR_HTTP_RESPONSE_STATUS_CODE,
	ATTR_SERVER_ADDRESS,
	ATTR_SERVER_PORT,
	ATTR_SERVICE_NAME,
	ATTR_URL_PATH,
	ATTR_URL_SCHEME,
	ATTR_USER_AGENT_ORIGINAL,
} from "@opentelemetry/semantic-conventions";
import { ATTR_HOST_NAME } from "@opentelemetry/semantic-conventions/incubating";
import jmespath from "jmespath";
import { name, version } from "../../package.json";

const hashSum = require("hash-sum") as (value: unknown) => string;

/**
 * @typedef {import('@opentelemetry/api').Tracer} Tracer
 * @typedef {import('@opentelemetry/api').Span} Span
 */

const ATTR_MSG_ID = "node_red.msg.id";
const ATTR_FLOW_ID = "node_red.flow.id";
const ATTR_FLOW_NAME = "node_red.flow.name";
const ATTR_SUBFLOW_ID = "node_red.subflow.id";
const ATTR_SUBFLOW_NAME = "node_red.subflow.name";
const ATTR_PARENT_FLOW_ID = "node_red.parent_flow.id";
const ATTR_PARENT_FLOW_NAME = "node_red.parent_flow.name";
const ATTR_NODE_ID = "node_red.node.id";
const ATTR_NODE_TYPE = "node_red.node.type";
const ATTR_NODE_NAME = "node_red.node.name";
const ATTR_IS_MESSAGE_CREATION = "node_red.msg.new";
const TRACE_CONTEXT_HEADER = "traceparent";
const NODE_RED_HTTP_REQUEST_NODE_HEADER = "x-node-red-request-node";
const ORPHAN_NODE_TYPES = ["switch", "rbe"];
const fakeSpan = {
	end: () => {},
	recordException: () => {},
	setStatus: () => {},
	setAttribute: () => {},
};

function resolveSafeSpanContext(
	span: Span | undefined,
): SpanContext | undefined {
	if (!span) {
		return;
	}
	try {
		if (
			typeof (span as Span & { spanContext?: unknown }).spanContext !==
			"function"
		) {
			return;
		}
		const spanContext = span.spanContext();
		return isSpanContextValid(spanContext) ? spanContext : undefined;
	} catch {
		return;
	}
}

type MessageSpanRecord = {
	parentSpan: Span;
	spans: Map<string, Span>;
	updateTimestamp: number;
	activeSubflowSpanIds: string[];
};

/**
 * The map of running parent spans, each message will be an entry, each span will be stored in its own spans map
 * @type {Map<string, MessageSpanRecord>}
 */
const msgSpans = new Map<string, MessageSpanRecord>();
const completedHttpMetricsMsgIds = new Map<string, number>();
const completedHttpResponseMsgIds = new Map<string, number>();
const OTEL_HOOK_NAMES = [
	"onSend.otel",
	"preDeliver.otel",
	"postDeliver.otel",
	"postReceive.otel",
	"onReceive.otel",
	"onComplete.otel",
] as const;

/**
 * Represents the OpenTelemetry Node-RED node configuration
 */
interface OTELConfig {
	url?: string;
	metricsUrl?: string;
	logsUrl?: string;
	protocol?: string;
	serviceName?: string;
	traceContextHeaderAliases?: string;
	tracesEnabled?: boolean;
	metricsEnabled?: boolean;
	logsEnabled?: boolean;
	flowEventLogsEnabled?: boolean;
	rootPrefix?: string;
	excludedNodeTypes?: string;
	includedNodeTypes?: string;
	propagateHeaderNodeTypes?: string;
	logLevel?: string;
	timeout?: number;
	attributeMappings?: AttributeMapping[];
}

interface AttributeMapping {
	key: string;
	path: string;
	flow?: string;
	nodeType?: string;
	isAfter?: boolean;
	[key: string]: unknown;
}

interface ResolvedOTELConfig {
	url?: string;
	metricsUrl?: string;
	logsUrl?: string;
	protocol: string;
	tracesProtocol: "grpc" | "proto" | "http";
	metricsProtocol: "grpc" | "proto" | "http";
	logsProtocol: "grpc" | "proto" | "http";
	serviceName: string;
	traceContextHeaderAliases: string;
	tracesEnabled: boolean;
	metricsEnabled: boolean;
	logsEnabled: boolean;
	flowEventLogsEnabled: boolean;
	rootPrefix: string;
	excludedNodeTypes: string;
	includedNodeTypes: string;
	propagateHeaderNodeTypes: string;
	logLevel: "off" | "error" | "warn" | "info" | "debug" | "trace";
	timeout: number;
	attributeMappings: AttributeMapping[];
}

interface RuntimeRequest {
	headers: Record<string, string | undefined>;
	ip?: string;
	method?: string;
	path?: string;
}

interface RuntimeResponse {
	_res?: { statusCode?: number };
}

interface OTelSpanExtension {
	attributes?: Record<string, unknown>;
	_creationTimestamp?: number;
	updateName?: (name: string) => void;
	name?: string;
}

type RuntimeNodeDef = NodeDef & {
	url?: string;
	method?: string;
	serverConfig?: { path: string };
	[key: string]: unknown;
};
type RuntimeMessage = NodeMessageInFlow & {
	otelRootMsgId?: string;
	otelStartTime?: number;
	otelHttpMetricsRecorded?: boolean;
	z?: string;
	headers?: Record<string, string>;
	userProperties?: Record<string, unknown>;
	properties?: { headers: Record<string, string> };
	req?: RuntimeRequest;
	res?: RuntimeResponse;
	statusCode?: number | string;
	requestTimeout?: unknown;
	responseUrl?: string;
	topic?: unknown;
	queue?: unknown;
	routingKey?: unknown;
	routing_key?: unknown;
	correlationId?: unknown;
	correlation_id?: unknown;
	partition?: unknown;
	key?: unknown;
	error?: unknown;
	[key: string]: unknown;
};

type HttpRequestInput = {
	statusCode: RuntimeMessage["statusCode"];
	payload: RuntimeMessage["payload"];
};

const httpRequestInputs = new WeakMap<
	RuntimeMessage,
	Map<string, HttpRequestInput>
>();
const httpRequestTimeoutOutputs = new WeakMap<RuntimeMessage, Set<string>>();

function captureHttpRequestInput(
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef | undefined,
): void {
	if (
		!nodeDefinition?.id ||
		normalizeNodeType(nodeDefinition.type) !== "http request"
	) {
		return;
	}
	let inputs = httpRequestInputs.get(msg);
	if (!inputs) {
		inputs = new Map();
		httpRequestInputs.set(msg, inputs);
	}
	inputs.set(nodeDefinition.id, {
		statusCode: msg.statusCode,
		payload: msg.payload,
	});
}

function takeHttpRequestInput(
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef,
): HttpRequestInput | undefined {
	if (!nodeDefinition.id) {
		return undefined;
	}
	const inputs = httpRequestInputs.get(msg);
	const input = inputs?.get(nodeDefinition.id);
	inputs?.delete(nodeDefinition.id);
	if (inputs?.size === 0) {
		httpRequestInputs.delete(msg);
	}
	return input;
}

function captureHttpRequestTimeoutOutput(
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef | undefined,
): void {
	if (
		!nodeDefinition?.id ||
		normalizeNodeType(nodeDefinition.type) !== "http request" ||
		(msg.statusCode !== "ETIMEDOUT" &&
			msg.statusCode !== "ESOCKETTIMEDOUT")
	) {
		return;
	}
	let outputs = httpRequestTimeoutOutputs.get(msg);
	if (!outputs) {
		outputs = new Set();
		httpRequestTimeoutOutputs.set(msg, outputs);
	}
	outputs.add(nodeDefinition.id);
}

function takeHttpRequestTimeoutOutput(
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef,
): boolean {
	if (!nodeDefinition.id) {
		return false;
	}
	const outputs = httpRequestTimeoutOutputs.get(msg);
	const hasTimeoutOutput = outputs?.delete(nodeDefinition.id) ?? false;
	if (outputs?.size === 0) {
		httpRequestTimeoutOutputs.delete(msg);
	}
	return hasTimeoutOutput;
}

type TextMapCarrier = Record<string, unknown>;
type RuntimeHookEvent = {
	msg: RuntimeMessage;
	source?: { node: RuntimeNodeDef };
	destination?: { node: RuntimeNodeDef };
	node?: { node: RuntimeNodeDef };
	error?: unknown;
};
type RuntimeRedNodeInstance = {
	id?: string;
	name?: string;
	type?: string;
	reqTimeout?: number;
	_flow?: {
		id?: string;
		label?: string;
		name?: string;
		subflow?: { name?: string };
	};
	subflow?: { name?: string };
	_def?: { label?: string; name?: string };
	label?: string;
};
type RuntimePluginRegistration = {
	type?: string;
	settings?: Record<string, unknown>;
	onadd?: () => Promise<void> | void;
	onremove?: () => Promise<void> | void;
	[key: string]: unknown;
};
type NodeRedUtilLogApi = {
	INFO?: unknown;
	ERROR?: unknown;
	WARN?: unknown;
	DEBUG?: unknown;
	TRACE?: unknown;
	FATAL?: unknown;
	AUDIT?: unknown;
	METRIC?: unknown;
	addHandler?: (handler: EventEmitter) => void;
	removeHandler?: (handler: EventEmitter) => void;
	log: (entry: NodeRedLogEntry) => void;
};
type NodeRedLogEntry = {
	level?: unknown;
	msg?: unknown;
	type?: string;
	id?: string;
	name?: string;
	timestamp?: unknown;
	[key: string]: unknown;
};
type RuntimeApi = NodeAPI & {
	nodes: NodeAPI["nodes"] & {
		getFlows?: () =>
			| {
					flows?: Array<{
						id?: string;
						type?: string;
						name?: string;
						label?: string;
					}>;
			  }
			| undefined;
	};
	plugins: NodeAPI["plugins"] & {
		registerPlugin?: (id: string, plugin: RuntimePluginRegistration) => void;
	};
};

/**
 * Shared state structure for all node instances
 */
interface SharedState {
	logLevel: "off" | "error" | "warn" | "info" | "debug" | "trace";
	rootPrefix: string;
	timeout: number;
	attributeMappings: AttributeMapping[];
	traceContextHeaderAliasesList: string[];
	excludedNodeTypesList: string[];
	includedNodeTypesList: string[];
	propagateHeaderNodeTypesList: string[];
	tracer: Tracer | null;
	provider: BasicTracerProvider | null;
	meterProvider: MeterProvider | null;
	loggerProvider: LoggerProvider | null;
	logger: Logger | null;
	metrics: {
		requestDuration: Histogram | null;
	};
	intervalId: NodeJS.Timeout | null;
	hooksRegistered: boolean;
	nodeRedLogApi: NodeRedUtilLogApi | null;
	nodeRedLogHandler: EventEmitter | null;
	flowEventLogsEnabled: boolean;
}

// Shared state for all node instances
const sharedState: SharedState = {
	logLevel: "info",
	rootPrefix: "",
	timeout: 10_000,
	attributeMappings: [],
	traceContextHeaderAliasesList: [],
	excludedNodeTypesList: [],
	includedNodeTypesList: [],
	propagateHeaderNodeTypesList: [],
	tracer: null,
	provider: null, // Trace provider
	meterProvider: null,
	loggerProvider: null,
	logger: null,
	metrics: {
		requestDuration: null,
	},
	intervalId: null,
	hooksRegistered: false,
	nodeRedLogApi: null,
	nodeRedLogHandler: null,
	flowEventLogsEnabled: true,
};

const DEFAULT_OTEL_TRACE_URL = "http://localhost:4318/v1/traces";
const DEFAULT_OTEL_METRICS_URL = "http://localhost:4318/v1/metrics";
const DEFAULT_OTEL_LOGS_URL = "http://localhost:4318/v1/logs";
const DEFAULT_OTEL_GRPC_URL = "http://localhost:4317";
const DEFAULT_OTEL_PROTOCOL = "http";
const DEFAULT_OTEL_SERVICE_NAME = "Node-RED";
const DEFAULT_ROOT_SPAN_NAME_PREFIX = "";
const DEFAULT_EXCLUDED_NODE_TYPES = "inject,debug,catch";
const DEFAULT_INCLUDED_NODE_TYPES = "";
const DEFAULT_PROPAGATE_HEADER_NODE_TYPES = "";
const DEFAULT_LOG_LEVEL = "warn";
const DEFAULT_TIMEOUT_SECONDS = 10;

const LOG_LEVEL_PRIORITY = {
	off: 0,
	error: 1,
	warn: 2,
	info: 3,
	debug: 4,
	trace: 5,
} as const;

type LogLevel = keyof typeof LOG_LEVEL_PRIORITY;

function splitCsv(value: string | undefined | null): string[] {
	return String(value ?? "")
		.split(",")
		.map((key) => key.trim())
		.filter((key) => key.length > 0);
}

function normalizeNodeType(nodeType: string | undefined | null): string {
	return String(nodeType ?? "")
		.trim()
		.toLowerCase();
}

function shouldSkipNodeType(nodeType: string | undefined | null): boolean {
	const normalizedNodeType = normalizeNodeType(nodeType);
	if (sharedState.excludedNodeTypesList.includes(normalizedNodeType)) {
		return true;
	}
	if (sharedState.includedNodeTypesList.length === 0) {
		return false;
	}
	return !sharedState.includedNodeTypesList.includes(normalizedNodeType);
}

function ensureSignalPath(
	urlValue: string | undefined,
	signalPath: "/v1/traces" | "/v1/metrics" | "/v1/logs",
	appendToExistingPath: boolean = false,
): string | undefined {
	if (!urlValue) return urlValue;
	if (!URL.canParse(String(urlValue))) {
		return urlValue;
	}
	const parsed = new URL(String(urlValue));
	if (parsed.pathname === "/" || parsed.pathname === "") {
		parsed.pathname = signalPath;
	} else if (appendToExistingPath && !parsed.pathname.endsWith(signalPath)) {
		const basePath = parsed.pathname.replace(/\/+$/, "");
		parsed.pathname = `${basePath}${signalPath}`;
	}
	return parsed.toString();
}

function ensureSignalPathFromGenericEndpoint(
	urlValue: string | undefined,
	signalPath: "/v1/traces" | "/v1/metrics" | "/v1/logs",
): string | undefined {
	if (!urlValue) return urlValue;
	if (!URL.canParse(String(urlValue))) {
		return urlValue;
	}
	const parsed = new URL(String(urlValue));
	if (parsed.pathname === "/" || parsed.pathname === "") {
		parsed.pathname = signalPath;
		return parsed.toString();
	}
	const trimmedPath = parsed.pathname.replace(/\/+$/, "");
	const remappedPath = trimmedPath.replace(
		/\/v1\/(?:traces|metrics|logs)$/u,
		signalPath,
	);
	if (remappedPath !== trimmedPath) {
		parsed.pathname = remappedPath;
		return parsed.toString();
	}
	if (!trimmedPath.endsWith(signalPath)) {
		parsed.pathname = `${trimmedPath}${signalPath}`;
	}
	return parsed.toString();
}

function normalizeGrpcEndpoint(
	urlValue: string | undefined,
): string | undefined {
	if (!urlValue) return urlValue;
	if (
		urlValue === DEFAULT_OTEL_TRACE_URL ||
		urlValue === DEFAULT_OTEL_METRICS_URL ||
		urlValue === DEFAULT_OTEL_LOGS_URL
	) {
		return DEFAULT_OTEL_GRPC_URL;
	}
	if (!URL.canParse(String(urlValue))) {
		return urlValue;
	}
	const parsed = new URL(String(urlValue));
	if (/\/v1\/(?:traces|metrics|logs)\/?$/u.test(parsed.pathname)) {
		parsed.pathname = "/";
	}
	return parsed.toString();
}

function parseNodeUrl(
	urlValue: string,
): { url: URL; isAbsolute: boolean } | undefined {
	if (URL.canParse(urlValue)) {
		return { url: new URL(urlValue), isAbsolute: true };
	}
	const fallbackBase = "http://localhost";
	if (URL.canParse(urlValue, fallbackBase)) {
		// Fallback base for relative paths (for pathname extraction only).
		return { url: new URL(urlValue, fallbackBase), isAbsolute: false };
	}
	return undefined;
}

function resolveProtocol(
	value: string | undefined,
): "grpc" | "proto" | "http" | undefined {
	const normalized = String(value ?? "")
		.trim()
		.toLowerCase();
	switch (normalized) {
		case "grpc":
			return "grpc";
		case "http/protobuf":
		case "protobuf":
		case "proto":
			return "proto";
		case "http/json":
		case "http":
		case "json":
			return "http";
		default:
			return undefined;
	}
}

function resolveLogLevel(value: string | undefined): LogLevel | undefined {
	const normalized = String(value ?? "")
		.trim()
		.toLowerCase();
	switch (normalized) {
		case "off":
		case "error":
		case "warn":
		case "info":
		case "debug":
		case "trace":
			return normalized;
		default:
			return undefined;
	}
}

function collectNodeRedLogLevels(logging: Record<string, unknown>): unknown[] {
	const levels: unknown[] = [
		(logging.console as { level?: unknown } | undefined)?.level,
		logging.level,
	];
	for (const [key, value] of Object.entries(logging)) {
		if (
			key !== "console" &&
			key !== "level" &&
			value &&
			typeof value === "object"
		) {
			levels.push((value as { level?: unknown }).level);
		}
	}
	return levels;
}

function resolveNodeRedLogLevel(settings: unknown): LogLevel | undefined {
	if (!settings || typeof settings !== "object") return undefined;
	const logging = (settings as { logging?: unknown }).logging;
	if (!logging || typeof logging !== "object") return undefined;
	for (const level of collectNodeRedLogLevels(
		logging as Record<string, unknown>,
	)) {
		const normalized = String(level ?? "")
			.trim()
			.toLowerCase();
		if (normalized === "fatal") return "error";
		const resolved = resolveLogLevel(normalized);
		if (resolved) return resolved;
	}
	return undefined;
}

function mapNodeRedLevelToPluginLevel(severityText: string): LogLevel {
	switch (severityText) {
		case "FATAL":
		case "ERROR":
			return "error";
		case "WARN":
			return "warn";
		case "INFO":
			return "info";
		case "DEBUG":
			return "debug";
		case "TRACE":
			return "trace";
		default:
			return "info";
	}
}

function parseExporterEnv(value: string | undefined): string[] {
	if (value === undefined) {
		return [];
	}
	return String(value)
		.split(",")
		.map((item) => item.trim().toLowerCase())
		.filter((item) => item.length > 0);
}

function resolveSignalEnabledFromEnv(
	exporterEnv: string | undefined,
): boolean | undefined {
	const exporters = parseExporterEnv(exporterEnv);
	if (exporters.length === 0) {
		return undefined;
	}
	if (exporters.includes("none")) {
		return false;
	}
	if (exporters.includes("otlp")) {
		return true;
	}
	return false;
}

function shouldLog(requiredLevel: LogLevel): boolean {
	return (
		LOG_LEVEL_PRIORITY[sharedState.logLevel] >=
		LOG_LEVEL_PRIORITY[requiredLevel]
	);
}

const CONSOLE_LOG_METHODS = new Map<string, "error" | "warn" | "log">([
	["error", "error"],
	["warn", "warn"],
	["info", "log"],
	["debug", "log"],
	["trace", "log"],
]);
const NODE_RED_LOG_KEYS = new Map<
	string,
	"ERROR" | "WARN" | "INFO" | "DEBUG" | "TRACE"
>([
	["error", "ERROR"],
	["warn", "WARN"],
	["info", "INFO"],
	["debug", "DEBUG"],
	["trace", "TRACE"],
]);

function logToConsole(
	level: Exclude<LogLevel, "off">,
	message: string,
	error: unknown,
): void {
	const method = CONSOLE_LOG_METHODS.get(level);
	if (!method) return;
	if (error !== undefined) console[method](message, error);
	else console[method](message);
}

function pluginLog(
	level: Exclude<LogLevel, "off">,
	message: string,
	error?: unknown,
): void {
	const logApi = getNodeRedUtilLogApi();
	const body =
		error !== undefined ? `${message} ${stringifyLogBody(error)}` : message;
	if (!logApi) {
		logToConsole(level, message, error);
		return;
	}
	const key = NODE_RED_LOG_KEYS.get(level);
	if (key !== undefined) logApi.log({ level: logApi[key], msg: body });
}

function stringifyLogBody(value: unknown): string {
	if (typeof value === "string") {
		return value;
	}
	if (value instanceof Error) {
		return value.stack || value.message;
	}
	if (value === null || value === undefined) {
		return "";
	}
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}

function getNodeRedUtilLogApi(): NodeRedUtilLogApi | null {
	if (sharedState.nodeRedLogApi) {
		return sharedState.nodeRedLogApi;
	}
	try {
		const nodeRedUtil = require("@node-red/util") as {
			log?: NodeRedUtilLogApi;
		};
		if (nodeRedUtil?.log) {
			sharedState.nodeRedLogApi = nodeRedUtil.log;
			return nodeRedUtil.log;
		}
	} catch {}
	return null;
}

const NODE_RED_SEVERITIES = [
	"FATAL",
	"ERROR",
	"WARN",
	"DEBUG",
	"TRACE",
] as const;
const TEXT_SEVERITIES = new Map<string, SeverityNumber>([
	["fatal", SeverityNumber.FATAL],
	["error", SeverityNumber.ERROR],
	["warn", SeverityNumber.WARN],
	["warning", SeverityNumber.WARN],
	["debug", SeverityNumber.DEBUG],
	["trace", SeverityNumber.TRACE],
]);

function resolveNodeRedSeverity(
	level: unknown,
	logApi: NodeRedUtilLogApi | null,
): { severityNumber: SeverityNumber; severityText: string } {
	if (level !== undefined && logApi) {
		const numericLevel =
			typeof level === "string" && /^\d+$/u.test(level.trim())
				? Number(level)
				: level;
		const numericSeverity = NODE_RED_SEVERITIES.find(
			(severity) => numericLevel === logApi[severity],
		);
		if (numericSeverity)
			return {
				severityNumber: SeverityNumber[numericSeverity],
				severityText: numericSeverity,
			};
	}
	const normalizedLevel = String(level ?? "")
		.trim()
		.toLowerCase();
	const severityNumber =
		TEXT_SEVERITIES.get(normalizedLevel) ?? SeverityNumber.INFO;
	return { severityNumber, severityText: SeverityNumber[severityNumber] };
}

function emitNodeRedRuntimeLog(entry: NodeRedLogEntry): void {
	if (!sharedState.logger) {
		return;
	}
	const logApi = getNodeRedUtilLogApi();
	const body = stringifyLogBody(entry.msg);
	if (!body) {
		return;
	}
	const { severityNumber, severityText } = resolveNodeRedSeverity(
		entry.level,
		logApi,
	);
	if (!shouldLog(mapNodeRedLevelToPluginLevel(severityText))) {
		return;
	}
	const attributes: Record<string, string | number> = {
		"node_red.event_type": "runtime.log",
		"node_red.log.level": severityText.toLowerCase(),
	};
	if (entry.type) {
		attributes["node_red.log.type"] = String(entry.type);
	}
	if (entry.id) {
		attributes["node_red.log.id"] = String(entry.id);
	}
	if (entry.name) {
		attributes["node_red.log.name"] = String(entry.name);
	}
	if (typeof entry.timestamp === "number") {
		attributes["node_red.log.timestamp"] = entry.timestamp;
	}
	sharedState.logger.emit({
		severityNumber,
		severityText,
		body,
		attributes,
		context: context.active(),
	});
}

function unregisterNodeRedLogHandler(): void {
	if (!sharedState.nodeRedLogHandler) {
		return;
	}
	const logApi = getNodeRedUtilLogApi();
	try {
		logApi?.removeHandler?.(sharedState.nodeRedLogHandler);
	} catch (error) {
		pluginLog("debug", "Failed to remove Node-RED log handler", error);
	}
	sharedState.nodeRedLogHandler.removeAllListeners("log");
	sharedState.nodeRedLogHandler = null;
}

function registerNodeRedLogHandler(): void {
	if (!sharedState.logger || sharedState.nodeRedLogHandler) {
		return;
	}
	const logApi = getNodeRedUtilLogApi();
	if (!logApi?.addHandler) {
		return;
	}
	const handler = new EventEmitter();
	handler.on("log", (entry: NodeRedLogEntry) => {
		try {
			emitNodeRedRuntimeLog(entry);
		} catch (error) {
			pluginLog("debug", "Failed to emit Node-RED runtime log", error);
		}
	});
	try {
		logApi.addHandler(handler);
		sharedState.nodeRedLogHandler = handler;
	} catch (error) {
		pluginLog("warn", "Failed to register Node-RED log handler", error);
	}
}

function maskUrlCredentials(urlValue: string): string {
	try {
		const parsedUrl = new URL(urlValue);
		if (parsedUrl.password.length > 0) {
			parsedUrl.password = "***";
			return parsedUrl.toString();
		}
		return urlValue;
	} catch {
		return urlValue;
	}
}

function formatStartupConfigSummary(config: ResolvedOTELConfig): string {
	const attributeMappingsCount = Array.isArray(config.attributeMappings)
		? config.attributeMappings.length
		: 0;
	const tracesUrl = config.tracesEnabled
		? config.url
			? maskUrlCredentials(config.url)
			: "n/a"
		: "disabled";
	const metricsUrl = config.metricsEnabled
		? config.metricsUrl
			? maskUrlCredentials(config.metricsUrl)
			: "n/a"
		: "disabled";
	const logsUrl = config.logsEnabled
		? config.logsUrl
			? maskUrlCredentials(config.logsUrl)
			: "n/a"
		: "disabled";

	return [
		`serviceName=${String(config.serviceName)}`,
		`logLevel=${String(config.logLevel)}`,
		`tracesEnabled=${String(config.tracesEnabled)}`,
		`tracesProtocol=${String(config.tracesProtocol)}`,
		`tracesUrl=${tracesUrl}`,
		`metricsEnabled=${String(config.metricsEnabled)}`,
		`metricsProtocol=${String(config.metricsProtocol)}`,
		`metricsUrl=${metricsUrl}`,
		`logsEnabled=${String(config.logsEnabled)}`,
		`flowEventLogsEnabled=${String(config.flowEventLogsEnabled)}`,
		`logsProtocol=${String(config.logsProtocol)}`,
		`logsUrl=${logsUrl}`,
		`rootPrefix=${String(config.rootPrefix)}`,
		`traceContextHeaderAliases=${String(config.traceContextHeaderAliases)}`,
		`excludedNodeTypes=${String(config.excludedNodeTypes)}`,
		`includedNodeTypes=${String(config.includedNodeTypes)}`,
		`propagateHeaderNodeTypes=${String(config.propagateHeaderNodeTypes)}`,
		`timeout=${String(config.timeout)}`,
		`attributeMappings=${String(attributeMappingsCount)}`,
	].join(", ");
}

type TelemetrySignal = "traces" | "metrics" | "logs";
type TelemetryProtocol = ResolvedOTELConfig["tracesProtocol"];
const SIGNAL_DEFAULT_URLS = {
	traces: DEFAULT_OTEL_TRACE_URL,
	metrics: DEFAULT_OTEL_METRICS_URL,
	logs: DEFAULT_OTEL_LOGS_URL,
};

function signalEnvironmentValue(
	signal: TelemetrySignal,
	field: "ENDPOINT" | "PROTOCOL",
): string | undefined {
	return process.env[`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_${field}`];
}

function configuredSignalEndpoint(
	config: OTELConfig,
	signal: TelemetrySignal,
): string | undefined {
	if (signal === "traces") return config.url || undefined;
	return config[`${signal}Url`] || undefined;
}

function configuredSignalHttpUrl(
	config: OTELConfig,
	signal: TelemetrySignal,
): string | undefined {
	const endpoint = configuredSignalEndpoint(config, signal);
	const path = `/v1/${signal}` as const;
	if (endpoint) return ensureSignalPath(endpoint, path);
	if (config.url) return ensureSignalPathFromGenericEndpoint(config.url, path);
	return ensureSignalPath(SIGNAL_DEFAULT_URLS[signal], path);
}

function configuredSignalUrl(
	config: OTELConfig,
	signal: TelemetrySignal,
	protocol: TelemetryProtocol,
): string | undefined {
	// Evaluate the HTTP URL even for gRPC, matching configuration validation order.
	const httpUrl = configuredSignalHttpUrl(config, signal);
	if (protocol !== "grpc") return httpUrl;
	const endpoint = configuredSignalEndpoint(config, signal);
	return (
		normalizeGrpcEndpoint(endpoint ?? (config.url || undefined)) ||
		DEFAULT_OTEL_GRPC_URL
	);
}

function resolveSignalConfig(
	config: OTELConfig,
	signal: TelemetrySignal,
): { url: string | undefined; protocol: TelemetryProtocol } {
	const envProtocol =
		signalEnvironmentValue(signal, "PROTOCOL") ||
		process.env.OTEL_EXPORTER_OTLP_PROTOCOL;
	const configuredProtocol =
		resolveProtocol(config.protocol || DEFAULT_OTEL_PROTOCOL) || "http";
	const protocol = resolveProtocol(envProtocol) || configuredProtocol;
	const specificEndpoint = signalEnvironmentValue(signal, "ENDPOINT");
	const genericEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
	const selectedEndpoint = specificEndpoint || genericEndpoint;
	const configuredUrl = configuredSignalUrl(config, signal, protocol);
	if (!selectedEndpoint) return { url: configuredUrl, protocol };
	const url =
		protocol === "grpc"
			? selectedEndpoint
			: ensureSignalPath(
					selectedEndpoint,
					`/v1/${signal}`,
					Boolean(!specificEndpoint && genericEndpoint),
				);
	return { url, protocol };
}

function resolveSignalEnabled(
	signal: TelemetrySignal,
	configured: boolean | undefined,
): boolean {
	const fromEnvironment = resolveSignalEnabledFromEnv(
		process.env[`OTEL_${signal.toUpperCase()}_EXPORTER`],
	);
	const defaultEnabled =
		signal === "traces" ||
		Boolean(
			signalEnvironmentValue(signal, "ENDPOINT") ||
				process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
		);
	return fromEnvironment ?? configured ?? defaultEnabled;
}

function resolveRuntimeString(
	environmentKey: string,
	configured: string | undefined,
	fallback: string,
): string {
	return process.env[environmentKey] ?? configured ?? fallback;
}

function resolveRuntimeLogLevel(
	config: OTELConfig,
	nodeRedSettings: unknown,
): LogLevel {
	const nodeRedLogLevel = resolveNodeRedLogLevel(nodeRedSettings);
	return (
		resolveLogLevel(process.env.OTEL_LOG_LEVEL) ||
		resolveLogLevel(config.logLevel) ||
		nodeRedLogLevel ||
		DEFAULT_LOG_LEVEL
	);
}

function resolveOpenTelemetryConfig(
	config: OTELConfig,
	nodeRedSettings?: unknown,
): ResolvedOTELConfig {
	const traces = resolveSignalConfig(config, "traces");
	const metrics = resolveSignalConfig(config, "metrics");
	const logs = resolveSignalConfig(config, "logs");
	return {
		url: traces.url,
		metricsUrl: metrics.url,
		logsUrl: logs.url,
		protocol: traces.protocol,
		tracesProtocol: traces.protocol,
		metricsProtocol: metrics.protocol,
		logsProtocol: logs.protocol,
		serviceName:
			process.env.OTEL_SERVICE_NAME ||
			config.serviceName ||
			DEFAULT_OTEL_SERVICE_NAME,
		tracesEnabled: resolveSignalEnabled("traces", config.tracesEnabled),
		metricsEnabled: resolveSignalEnabled("metrics", config.metricsEnabled),
		logsEnabled: resolveSignalEnabled("logs", config.logsEnabled),
		flowEventLogsEnabled: config.flowEventLogsEnabled ?? true,
		rootPrefix: config.rootPrefix ?? DEFAULT_ROOT_SPAN_NAME_PREFIX,
		excludedNodeTypes: resolveRuntimeString(
			"OTEL_EXCLUDED_NODE_TYPES",
			config.excludedNodeTypes,
			DEFAULT_EXCLUDED_NODE_TYPES,
		),
		includedNodeTypes: resolveRuntimeString(
			"OTEL_INCLUDED_NODE_TYPES",
			config.includedNodeTypes,
			DEFAULT_INCLUDED_NODE_TYPES,
		),
		propagateHeaderNodeTypes: resolveRuntimeString(
			"OTEL_PROPAGATE_HEADER_NODE_TYPES",
			config.propagateHeaderNodeTypes,
			DEFAULT_PROPAGATE_HEADER_NODE_TYPES,
		),
		traceContextHeaderAliases: resolveRuntimeString(
			"OTEL_TRACE_CONTEXT_HEADER_ALIASES",
			config.traceContextHeaderAliases,
			"",
		),
		logLevel: resolveRuntimeLogLevel(config, nodeRedSettings),
		timeout: config.timeout ?? DEFAULT_TIMEOUT_SECONDS,
		attributeMappings: config.attributeMappings ?? [],
	};
}

function normalizeTimeoutMs(timeoutSeconds: string | number): number {
	const parsedValue = Number(timeoutSeconds);
	if (!Number.isFinite(parsedValue) || parsedValue <= 0) {
		return 10_000;
	}
	return parsedValue * 1000;
}

function sanitizeAttributeMappings(mappings: unknown): AttributeMapping[] {
	if (!Array.isArray(mappings)) {
		return [];
	}
	return mappings.filter((mapping) => {
		if (!mapping || typeof mapping !== "object") {
			return false;
		}
		const typedMapping = mapping as Partial<AttributeMapping>;
		const key = String(typedMapping.key ?? "").trim();
		const path = String(typedMapping.path ?? "").trim();
		return key.length > 0 && path.length > 0;
	}) as AttributeMapping[];
}

function sanitizeTraceContextHeaderAliases(aliases: unknown): string[] {
	if (!Array.isArray(aliases)) {
		return [];
	}
	const sanitizedAliases = new Set<string>();
	for (const alias of aliases) {
		if (typeof alias !== "string") {
			continue;
		}
		const normalizedAlias = alias.trim();
		if (normalizedAlias.length === 0) {
			continue;
		}
		sanitizedAliases.add(normalizedAlias);
	}
	return [...sanitizedAliases];
}

function setAttributeIfPrimitive(
	target: Record<string, string | number | boolean | undefined>,
	key: string,
	value: unknown,
): void {
	if (
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean"
	) {
		target[key] = value;
	}
}

function extractEndpointFromNode(
	nodeDefinition: RuntimeNodeDef,
): string | undefined {
	if (typeof nodeDefinition.serverConfig?.path === "string") {
		return nodeDefinition.serverConfig.path;
	}
	if (typeof nodeDefinition.url === "string") {
		return nodeDefinition.url;
	}
	return undefined;
}

type AutoSpanAttributes = Record<string, string | number | boolean | undefined>;

function addEndpointAttributes(
	attributes: AutoSpanAttributes,
	endpoint: string | undefined,
): void {
	if (!endpoint) return;
	const parsedUrl = parseNodeUrl(endpoint);
	if (!parsedUrl) {
		attributes[ATTR_URL_PATH] = endpoint;
		return;
	}
	attributes[ATTR_URL_PATH] = parsedUrl.url.pathname;
	if (parsedUrl.isAbsolute) {
		attributes[ATTR_SERVER_ADDRESS] = parsedUrl.url.hostname;
		attributes[ATTR_SERVER_PORT] = parsedUrl.url.port;
		attributes[ATTR_URL_SCHEME] = parsedUrl.url.protocol.replace(":", "");
	}
}

function addRequestAttributes(
	attributes: AutoSpanAttributes,
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef,
): void {
	const incomingMethod = msg.req?.method ?? nodeDefinition.method;
	if (incomingMethod)
		attributes[ATTR_HTTP_REQUEST_METHOD] = String(incomingMethod).toUpperCase();
	if (msg.req?.path && !attributes[ATTR_URL_PATH])
		attributes[ATTR_URL_PATH] = msg.req.path;
	setAttributeIfPrimitive(attributes, ATTR_CLIENT_ADDRESS, msg.req?.ip);
	addRequestHeaderAttributes(attributes, msg.req?.headers);
}

function addRequestHeaderAttributes(
	attributes: AutoSpanAttributes,
	headers: RuntimeRequest["headers"] | undefined,
): void {
	setAttributeIfPrimitive(
		attributes,
		ATTR_HTTP_REQUEST_HEADER("x-forwarded-for"),
		headers?.["x-forwarded-for"],
	);
	setAttributeIfPrimitive(
		attributes,
		ATTR_USER_AGENT_ORIGINAL,
		headers?.["user-agent"],
	);
}

function buildAutoSpanAttributes(
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef,
): AutoSpanAttributes {
	const attributes: AutoSpanAttributes = {};
	addEndpointAttributes(attributes, extractEndpointFromNode(nodeDefinition));
	addRequestAttributes(attributes, msg, nodeDefinition);
	setAttributeIfPrimitive(attributes, "node_red.msg.topic", msg.topic);
	setAttributeIfPrimitive(attributes, "node_red.msg.queue", msg.queue);
	setAttributeIfPrimitive(
		attributes,
		"node_red.msg.routing_key",
		msg.routingKey ?? msg.routing_key,
	);
	setAttributeIfPrimitive(
		attributes,
		"node_red.msg.correlation_id",
		msg.correlationId ?? msg.correlation_id,
	);
	setAttributeIfPrimitive(attributes, "node_red.msg.partition", msg.partition);
	setAttributeIfPrimitive(attributes, "node_red.msg.key", msg.key);
	return attributes;
}

function hasHttpServerContext(
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef,
): boolean {
	return Boolean(
		msg.req?.headers ||
			msg.req?.method ||
			msg.req?.path ||
			nodeDefinition.method,
	);
}

function hasHttpResponseContext(msg: RuntimeMessage): boolean {
	return Boolean(msg.res?._res?.statusCode || msg.req?.method || msg.req?.path);
}

function captureHttpStartTimeIfNeeded(
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef,
): void {
	if (msg.otelStartTime !== undefined) {
		return;
	}
	if (!hasHttpServerContext(msg, nodeDefinition)) {
		return;
	}
	msg.otelStartTime = Date.now();
}

function shouldHandleTerminalHttpResponse(
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef,
): boolean {
	if (nodeDefinition.type === "http response") {
		return true;
	}
	const response = msg.res?._res as
		| { finished?: boolean; headersSent?: boolean }
		| undefined;
	return Boolean(response?.finished || response?.headersSent);
}

const propagator = new CompositePropagator({
	propagators: [
		new JaegerPropagator(),
		new W3CTraceContextPropagator(),
		new W3CBaggagePropagator(),
		new B3Propagator(),
		new B3Propagator({
			injectEncoding: B3InjectEncoding.MULTI_HEADER,
		}),
	],
});

type CarrierAdapter = {
	getCarrier: (msg: RuntimeMessage) => TextMapCarrier | undefined;
	ensureCarrier?: (msg: RuntimeMessage) => TextMapCarrier | undefined;
};

function isTextMapCarrier(value: unknown): value is TextMapCarrier {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const EXTRACT_CARRIER_ADAPTERS: CarrierAdapter[] = [
	{
		getCarrier: (msg) =>
			isTextMapCarrier(msg.req?.headers) && (msg.req?.method || msg.req?.path)
				? (msg.req.headers as TextMapCarrier)
				: undefined,
	},
	{
		getCarrier: (msg) =>
			isTextMapCarrier(msg.userProperties)
				? (msg.userProperties as TextMapCarrier)
				: undefined,
	},
	{
		getCarrier: (msg) =>
			isTextMapCarrier(msg.properties?.headers)
				? (msg.properties.headers as TextMapCarrier)
				: undefined,
	},
	{
		getCarrier: (msg) =>
			isTextMapCarrier(msg.headers)
				? (msg.headers as TextMapCarrier)
				: undefined,
	},
];

const PROPAGATION_CARRIER_ADAPTERS: CarrierAdapter[] = [
	{
		getCarrier: (msg) =>
			isTextMapCarrier(msg.properties?.headers)
				? (msg.properties.headers as TextMapCarrier)
				: undefined,
		ensureCarrier: (msg) => {
			if (!msg.properties) {
				return undefined;
			}
			if (!isTextMapCarrier(msg.properties.headers)) {
				msg.properties.headers = {};
			}
			return msg.properties.headers as TextMapCarrier;
		},
	},
	{
		getCarrier: (msg) =>
			isTextMapCarrier(msg.userProperties)
				? (msg.userProperties as TextMapCarrier)
				: undefined,
	},
	{
		getCarrier: (msg) =>
			isTextMapCarrier(msg.headers)
				? (msg.headers as TextMapCarrier)
				: undefined,
		ensureCarrier: (msg) => {
			if (!isTextMapCarrier(msg.headers)) {
				msg.headers = {};
			}
			return msg.headers as TextMapCarrier;
		},
	},
];

function resolveExtractionCarrier(
	msg: RuntimeMessage,
): TextMapCarrier | undefined {
	for (const adapter of EXTRACT_CARRIER_ADAPTERS) {
		const carrier = adapter.getCarrier(msg);
		if (carrier) {
			return carrier;
		}
	}
	return undefined;
}

function getCarrierStringValue(
	carrier: TextMapCarrier,
	fieldName: string,
): string | undefined {
	const normalizedFieldName = fieldName.toLowerCase();
	for (const [key, value] of Object.entries(carrier)) {
		if (key.toLowerCase() !== normalizedFieldName) {
			continue;
		}
		if (typeof value === "string" && value.length > 0) {
			return value;
		}
	}
	return undefined;
}

function getCarrierFieldNameIgnoringCase(
	carrier: TextMapCarrier,
	fieldName: string,
): string | undefined {
	const normalizedFieldName = fieldName.toLowerCase();
	return Object.keys(carrier).find(
		(key) => key.toLowerCase() === normalizedFieldName,
	);
}

function removeCarrierFieldIgnoringCase(
	carrier: TextMapCarrier,
	fieldName: string,
): void {
	const normalizedFieldName = fieldName.toLowerCase();

	for (const key of Object.keys(carrier)) {
		if (key.toLowerCase() === normalizedFieldName) {
			delete carrier[key];
		}
	}
}

function calculateNodeRedHttpRequestHeaderHash(
	carrier: TextMapCarrier,
): string {
	const headers = { ...carrier };
	removeCarrierFieldIgnoringCase(headers, NODE_RED_HTTP_REQUEST_NODE_HEADER);
	return hashSum(headers);
}

function isUnchangedNodeRedHttpResponseHeaders(
	carrier: TextMapCarrier,
): boolean {
	const headerHash = getCarrierStringValue(
		carrier,
		NODE_RED_HTTP_REQUEST_NODE_HEADER,
	);
	if (headerHash === undefined) {
		return false;
	}
	return calculateNodeRedHttpRequestHeaderHash(carrier) === headerHash;
}

function refreshNodeRedHttpResponseHeaderHash(carrier: TextMapCarrier): void {
	const hashHeaderName = getCarrierFieldNameIgnoringCase(
		carrier,
		NODE_RED_HTTP_REQUEST_NODE_HEADER,
	);
	if (hashHeaderName === undefined) {
		return;
	}
	carrier[hashHeaderName] = calculateNodeRedHttpRequestHeaderHash(carrier);
}

function discardUnchangedNodeRedHttpResponseHeaders(msg: RuntimeMessage): void {
	if (
		isTextMapCarrier(msg.headers) &&
		isUnchangedNodeRedHttpResponseHeaders(msg.headers)
	) {
		delete msg.headers;
	}
}

function setCarrierFieldIgnoringCase(
	carrier: TextMapCarrier,
	fieldName: string,
	value: string,
): void {
	const normalizedFieldName = fieldName.toLowerCase();
	for (const key of Object.keys(carrier)) {
		if (key.toLowerCase() !== normalizedFieldName) {
			continue;
		}
		if (key !== fieldName) {
			delete carrier[key];
		}
	}
	carrier[fieldName] = value;
}

function normalizeTraceContextCarrier(carrier: TextMapCarrier): TextMapCarrier {
	const traceparent = getCarrierStringValue(carrier, TRACE_CONTEXT_HEADER);
	if (traceparent !== undefined) {
		return carrier;
	}
	for (const alias of sharedState.traceContextHeaderAliasesList) {
		const aliasValue = getCarrierStringValue(carrier, alias);
		if (aliasValue !== undefined) {
			return {
				...carrier,
				[TRACE_CONTEXT_HEADER]: aliasValue,
			};
		}
	}
	return carrier;
}

function listPropagationCarriers(msg: RuntimeMessage): TextMapCarrier[] {
	const carriers: TextMapCarrier[] = [];
	for (const adapter of PROPAGATION_CARRIER_ADAPTERS) {
		const carrier = adapter.getCarrier(msg);
		if (carrier) {
			if (!Object.isExtensible(carrier)) {
				continue;
			}
			carriers.push(carrier);
		}
	}
	return carriers;
}

function resolvePropagationCarrier(msg: RuntimeMessage): TextMapCarrier {
	const carriers = resolvePropagationCarriers(msg);
	return carriers[0];
}

function ensureHeadersCarrier(msg: RuntimeMessage): TextMapCarrier | undefined {
	const headersAdapter = PROPAGATION_CARRIER_ADAPTERS.at(-1);
	if (!headersAdapter?.ensureCarrier || !Object.isExtensible(msg))
		return undefined;
	return headersAdapter.ensureCarrier(msg);
}

function appendHeadersCarrier(
	carriers: TextMapCarrier[],
	msg: RuntimeMessage,
): void {
	const headers = ensureHeadersCarrier(msg);
	if (headers && Object.isExtensible(headers) && !carriers.includes(headers))
		carriers.push(headers);
}

function canEnsureCarrier(
	adapter: CarrierAdapter,
	msg: RuntimeMessage,
): boolean {
	if (!adapter.ensureCarrier) return false;
	if (
		adapter === PROPAGATION_CARRIER_ADAPTERS[0] &&
		!Object.isExtensible(msg.properties ?? {})
	)
		return false;
	if (
		adapter === PROPAGATION_CARRIER_ADAPTERS.at(-1) &&
		!Object.isExtensible(msg)
	)
		return false;
	return true;
}

function createPropagationCarrier(
	msg: RuntimeMessage,
): TextMapCarrier | undefined {
	for (const adapter of PROPAGATION_CARRIER_ADAPTERS) {
		if (!canEnsureCarrier(adapter, msg)) continue;
		const carrier = adapter.ensureCarrier?.(msg);
		if (carrier) return carrier;
	}
	return undefined;
}

function fallbackPropagationCarriers(msg: RuntimeMessage): TextMapCarrier[] {
	if (!Object.isExtensible(msg)) return [{}];
	msg.headers = isTextMapCarrier(msg.headers) ? { ...msg.headers } : {};
	return [msg.headers as TextMapCarrier];
}

function resolvePropagationCarriers(msg: RuntimeMessage): TextMapCarrier[] {
	if (!isTextMapCarrier(msg)) return [{}];
	try {
		const existing = listPropagationCarriers(msg);
		if (existing.length > 0) {
			appendHeadersCarrier(existing, msg);
			return existing;
		}
		const created = createPropagationCarrier(msg);
		if (!created) return fallbackPropagationCarriers(msg);
		const carriers = Object.isExtensible(created) ? [created] : [];
		appendHeadersCarrier(carriers, msg);
		return carriers.length > 0 ? carriers : fallbackPropagationCarriers(msg);
	} catch (error) {
		pluginLog(
			"warn",
			"Failed to resolve propagation carriers for message mutation; using safe fallback.",
			error,
		);
		return [{}];
	}
}

function clearPropagationFields(carrier: TextMapCarrier): void {
	const lowerCaseFields = new Set(
		propagator.fields().map((field: string) => field.toLowerCase()),
	);
	lowerCaseFields.add(TRACE_CONTEXT_HEADER.toLowerCase());
	for (const alias of sharedState.traceContextHeaderAliasesList) {
		lowerCaseFields.add(alias.toLowerCase());
	}
	Object.keys(carrier).forEach((field) => {
		if (lowerCaseFields.has(field.toLowerCase())) {
			delete carrier[field];
		}
	});
}

function mirrorTraceContextAliases(carrier: TextMapCarrier): void {
	const traceparent = getCarrierStringValue(carrier, TRACE_CONTEXT_HEADER);
	if (traceparent === undefined) {
		return;
	}
	for (const alias of sharedState.traceContextHeaderAliasesList) {
		setCarrierFieldIgnoringCase(carrier, alias, traceparent);
	}
}

/**
 * Get parent span id or current message id if there is none
 * @param {{ otelRootMsgId?: string; _msgid: string }} msg Message data to be used to retrieve the parent span id `otelRootMsgId`
 * @returns {string}
 */
function getMsgId(msg: { otelRootMsgId?: string; _msgid: string }): string {
	return msg.otelRootMsgId ? msg.otelRootMsgId : msg._msgid;
}

/**
 * Return the span identifier for this node and message
 * @param {{ otelRootMsgId?: string; _msgid: string }} msg Message data to be used to retrieve the parent message id
 * @param {NodeDef} nodeDefinition Current node definition
 * @returns {string}
 */
function getSpanId(
	msg: { otelRootMsgId?: string; _msgid: string },
	nodeDefinition: NodeDef,
): string {
	const msgId =
		nodeDefinition.type === "split" && msg.otelRootMsgId
			? msg.otelRootMsgId
			: msg._msgid;
	return `${msgId}#${nodeDefinition.id}`;
}

/**
 * Get the name of a flow (or subflow) by its ID
 * @param {RuntimeApi} RED Node-RED runtime object
 * @param {string} flowId
 * @returns {string|undefined}
 */
function getFlowOrSubflowName(
	RED: RuntimeApi,
	flowId: string | undefined,
): string | undefined {
	if (!RED?.nodes || !flowId) return undefined;
	const flowConfig = RED.nodes.getFlows?.();
	const flowEntry = flowConfig?.flows?.find((entry) => entry.id === flowId);
	if (flowEntry) {
		return flowEntry.label ?? flowEntry.name;
	}
	const flow = RED.nodes.getNode?.(flowId) as
		| RuntimeRedNodeInstance
		| undefined;
	return flow?.name;
}

function getFlowNameFromRuntimeNode(
	runtimeNode: RuntimeRedNodeInstance | undefined,
): string | undefined {
	return runtimeNode?._flow?.label ?? runtimeNode?._flow?.name;
}

function getSubflowNameFromRuntimeNode(
	runtimeNode: RuntimeRedNodeInstance | undefined,
): string | undefined {
	return (
		runtimeNode?._flow?.subflow?.name ||
		runtimeNode?.subflow?.name ||
		runtimeNode?._def?.label ||
		runtimeNode?._def?.name
	);
}

function getSubflowIdFromType(
	nodeType: string | undefined,
): string | undefined {
	if (!nodeType || !nodeType.startsWith("subflow:")) {
		return undefined;
	}
	return nodeType.slice("subflow:".length) || undefined;
}

function findConfiguredSubflow(RED: RuntimeApi, subflowId: string) {
	const flowConfig = RED.nodes.getFlows?.();
	return flowConfig?.flows?.find(
		(entry) => entry.type === "subflow" && entry.id === subflowId,
	);
}

function resolveSubflowNameById(
	RED: RuntimeApi | undefined,
	subflowId: string | undefined,
): string | undefined {
	if (!RED?.nodes || !subflowId) return undefined;
	const subflowEntry = findConfiguredSubflow(RED, subflowId);
	if (subflowEntry) return subflowEntry.label ?? subflowEntry.name;
	const subflowDefinition = RED.nodes.getNode?.(subflowId) as
		| RuntimeRedNodeInstance
		| undefined;
	return subflowDefinition?.type === "subflow"
		? subflowDefinition.name
		: undefined;
}

function getContainingSubflow(RED: RuntimeApi, nodeDefinition: RuntimeNodeDef) {
	const subflowId = nodeDefinition.z;
	const subflowName = resolveSubflowNameById(RED, subflowId);
	if (subflowId && subflowName) {
		return { id: subflowId, name: subflowName };
	}
	return undefined;
}

function getSubflowNameFromType(
	RED: RuntimeApi,
	nodeType: string | undefined,
): string | undefined {
	const subflowId = getSubflowIdFromType(nodeType);
	return resolveSubflowNameById(RED, subflowId);
}

function getRuntimeNode(
	RED: RuntimeApi,
	nodeId: string,
): RuntimeRedNodeInstance | undefined {
	return RED.nodes?.getNode?.(nodeId) as RuntimeRedNodeInstance | undefined;
}

function resolveSubflowInstanceName(
	RED: RuntimeApi,
	nodeDefinition: RuntimeNodeDef,
	runtimeNode: RuntimeRedNodeInstance | undefined,
): string | undefined {
	return (
		nodeDefinition.name ||
		getSubflowNameFromType(RED, nodeDefinition.type) ||
		getSubflowNameFromRuntimeNode(runtimeNode) ||
		runtimeNode?.name
	);
}

function getResolvedNodeName(
	RED: RuntimeApi,
	nodeDefinition: RuntimeNodeDef,
): string | undefined {
	const runtimeNode = nodeDefinition.id
		? (RED.nodes.getNode?.(nodeDefinition.id) as
				| RuntimeRedNodeInstance
				| undefined)
		: undefined;
	if (isSubflowNodeType(nodeDefinition.type))
		return resolveSubflowInstanceName(RED, nodeDefinition, runtimeNode);
	return nodeDefinition.name || runtimeNode?.name;
}

function isSubflowNodeType(nodeType: string | undefined): boolean {
	if (!nodeType) {
		return false;
	}
	return nodeType.startsWith("subflow:");
}

function formatFlowLogMessage(
	msgId: string,
	originalMsgId: string,
	event: RuntimeHookEvent,
): string {
	let message = `rootMsgId: ${msgId}, _msgId: ${originalMsgId}:`;
	if (event.source?.node)
		message += ` src: ${event.source.node.type} ${event.source.node.id}`;
	if (event.destination?.node)
		message += ` >> dest: ${event.destination.node.type} ${event.destination.node.id}`;
	if (event.node?.node)
		message += ` ## node: ${event.node.node.type} ${event.node.node.id}`;
	return message;
}

function resolveFlowLogSpan(
	msgId: string,
	msg: RuntimeMessage,
	spanNode: RuntimeNodeDef | undefined,
): { candidate: Span | undefined; parentSpan: Span | undefined } {
	const parent = msgSpans.get(msgId);
	const parentSpan = parent?.parentSpan;
	const candidate =
		spanNode && parent
			? parent.spans.get(getSpanId(msg, spanNode)) || parentSpan
			: parentSpan;
	return { candidate, parentSpan };
}

function resolveFlowLogContext(
	msgId: string,
	msg: RuntimeMessage,
	event: RuntimeHookEvent,
): Context {
	const spanNode =
		event.node?.node || event.destination?.node || event.source?.node;
	const { candidate, parentSpan } = resolveFlowLogSpan(msgId, msg, spanNode);
	const spanContext =
		resolveSafeSpanContext(candidate) ??
		(candidate === parentSpan ? undefined : resolveSafeSpanContext(parentSpan));
	return spanContext
		? trace.setSpanContext(context.active(), spanContext)
		: context.active();
}

function buildFlowLogAttributes(
	msgId: string,
	originalMsgId: string,
	event: RuntimeHookEvent,
	eventType: string,
	flowName: string | undefined,
): Record<string, string> {
	const attributes: Record<string, string> = {
		[ATTR_MSG_ID]: msgId,
		"node_red.msg._msgid": originalMsgId,
		"node_red.event_type": eventType,
	};
	if (flowName) attributes[ATTR_FLOW_NAME] = flowName;
	if (event.source?.node) {
		attributes[ATTR_NODE_ID] = event.source.node.id;
		attributes[ATTR_NODE_TYPE] = event.source.node.type;
	}
	if (event.destination?.node) {
		attributes["node_red.destination.id"] = event.destination.node.id;
		attributes["node_red.destination.type"] = event.destination.node.type;
	}
	if (event.node?.node) {
		attributes[ATTR_NODE_ID] = event.node.node.id;
		attributes[ATTR_NODE_TYPE] = event.node.node.type;
	}
	return attributes;
}

/**
 * @param {RuntimeApi} RED Node-RED runtime object
 * @param {NodeDef | null} node OTEL node (for using Node-RED utilities)
 * @param {string} eventType
 * @param {RuntimeHookEvent} event
 * @returns {void}
 */
function logEvent(
	RED: RuntimeApi,
	_node: NodeDef | null,
	eventType: string,
	event: RuntimeHookEvent,
): void {
	if (!event.msg) return;
	const emitOtelLogger =
		sharedState.logger && sharedState.flowEventLogsEnabled && shouldLog("info");
	const msgId = getMsgId(event.msg);
	const originalMsgId = event.msg._msgid;
	const flowName = event.msg.z
		? getFlowOrSubflowName(RED, event.msg.z)
		: undefined;
	const body = `${eventType}: ${formatFlowLogMessage(msgId, originalMsgId, event)}`;
	pluginLog("debug", body);
	if (!emitOtelLogger) return;
	try {
		const emitContext = resolveFlowLogContext(msgId, event.msg, event);
		const attributes = buildFlowLogAttributes(
			msgId,
			originalMsgId,
			event,
			eventType,
			flowName,
		);
		sharedState.logger?.emit({
			severityNumber: SeverityNumber.INFO,
			severityText: "INFO",
			body,
			attributes,
			context: emitContext,
		});
	} catch (error) {
		pluginLog("error", `An error occurred during logging ${eventType}`, error);
	}
}

function expireCompletedMessages(
	completed: Map<string, number>,
	now: number,
): void {
	for (const [msgId, recordedTimestamp] of completed) {
		if (recordedTimestamp < now - sharedState.timeout) completed.delete(msgId);
	}
}

function endOutdatedParentSpan(
	msgId: string,
	msgSpan: MessageSpanRecord,
): void {
	pluginLog(
		"debug",
		`Parent span "${(msgSpan.parentSpan as Span & OTelSpanExtension).name ?? ""}" ${msgId} is outdated, ending`,
	);
	try {
		msgSpan.parentSpan.end(msgSpan.updateTimestamp);
	} catch (error) {
		pluginLog("warn", "Failed to end outdated parent span", error);
	}
	msgSpans.delete(msgId);
	completedHttpMetricsMsgIds.delete(msgId);
	completedHttpResponseMsgIds.delete(msgId);
}

/**
 * Delete outdated message spans
 */
function deleteOutdatedMsgSpans(): void {
	const now = Date.now();
	try {
		expireCompletedMessages(completedHttpMetricsMsgIds, now);
		expireCompletedMessages(completedHttpResponseMsgIds, now);
		for (const [msgId, msgSpan] of msgSpans) {
			if (msgSpan.updateTimestamp < now - sharedState.timeout)
				endOutdatedParentSpan(msgId, msgSpan);
		}
	} catch (error) {
		pluginLog("error", "An error occurred during span cleaning", error);
	}
}

/**
 * Attribute value must be a non-null string, boolean, floating point value, integer, or an array of these values
 * ({@link https://opentelemetry.io/docs/concepts/signals/traces/#attributes OTEL doc})
 * @param {unknown} input Data whose type needs to be tested
 * @returns {boolean} Is the input data a primitive?
 **/
function isPrimitive(input: unknown): boolean {
	if (Array.isArray(input)) {
		return input.every(isPrimitive);
	}
	return ["string", "number", "boolean"].includes(typeof input);
}

/**
 * Use message data to provide user custom span attributes
 * @param {boolean} isAfter Should attribute analysis be after node processing?
 * @param {unknown} data Message data to be used for parsing
 * @param {string} flowId Flow identifier
 * @param {string} nodeType Node type (ex: `http in`, `function`)
 * @returns {Record<string, string | number | boolean > | undefined} Custom attributes as record or undefined
 */
function parseAttribute(
	isAfter: boolean,
	data: unknown,
	flowId: string,
	nodeType: string,
): Record<string, string | number | boolean> | undefined {
	if (sharedState.attributeMappings.length === 0) {
		return;
	}
	const attributes: Record<string, string | number | boolean> = {};
	sharedState.attributeMappings
		.filter(
			(mapping) =>
				(mapping.flow === "" || mapping.flow === flowId) &&
				(mapping.nodeType === "" || mapping.nodeType === nodeType) &&
				mapping.isAfter === isAfter,
		)
		.forEach((mapping) => {
			try {
				const result = jmespath.search(data, mapping.path);
				if (isPrimitive(result)) {
					attributes[mapping.key] = result;
				}
			} catch (error) {
				pluginLog(
					"warn",
					`An error occurred during span attribute parsing (key: ${mapping.key}, path: ${mapping.path}): ${(error as Error).message}`,
				);
			}
		});
	return attributes;
}

const SPAN_KINDS = new Map<string, SpanKind>([
	["http in", SpanKind.SERVER],
	["tcp in", SpanKind.SERVER],
	["udp in", SpanKind.SERVER],
	["http request", SpanKind.CLIENT],
	["tcp request", SpanKind.CLIENT],
	["mqtt in", SpanKind.CONSUMER],
	["amqp-in", SpanKind.CONSUMER],
	["amqp-in-manual-ack", SpanKind.CONSUMER],
	["websocket in", SpanKind.CONSUMER],
	["mqtt out", SpanKind.PRODUCER],
	["amqp-out", SpanKind.PRODUCER],
	["websocket out", SpanKind.PRODUCER],
]);

function resolveSpanKind(nodeType: string): SpanKind {
	return SPAN_KINDS.get(nodeType) ?? SpanKind.INTERNAL;
}

function buildCommonAttributes(
	msgId: string,
	nodeDefinition: RuntimeNodeDef,
	nodeName: string | undefined,
	flowName: string | undefined,
	subflowId?: string,
	subflowName?: string,
	parentFlowId?: string,
	parentFlowName?: string,
): Record<string, string | undefined> {
	const commonAttributes: Record<string, string | undefined> = {
		[ATTR_MSG_ID]: msgId,
		[ATTR_FLOW_ID]: nodeDefinition.z,
		[ATTR_NODE_ID]: nodeDefinition.id,
		[ATTR_NODE_TYPE]: nodeDefinition.type,
		[ATTR_NODE_NAME]: nodeName,
	};
	if (flowName) {
		commonAttributes[ATTR_FLOW_NAME] = flowName;
	}
	if (subflowId) {
		commonAttributes[ATTR_SUBFLOW_ID] = subflowId;
	}
	if (subflowName) {
		commonAttributes[ATTR_SUBFLOW_NAME] = subflowName;
	}
	if (parentFlowId) {
		commonAttributes[ATTR_PARENT_FLOW_ID] = parentFlowId;
	}
	if (parentFlowName) {
		commonAttributes[ATTR_PARENT_FLOW_NAME] = parentFlowName;
	}
	return commonAttributes;
}

function extractIncomingContext(msg: RuntimeMessage): Context | undefined {
	const carrier = resolveExtractionCarrier(msg);
	return carrier
		? propagator.extract(
				context.active(),
				normalizeTraceContextCarrier(carrier),
				defaultTextMapGetter,
			)
		: undefined;
}

function createAndStoreParentSpan(
	tracer: Tracer,
	msg: RuntimeMessage,
	msgId: string,
	spanName: string,
	nodeDefinition: RuntimeNodeDef,
	kind: SpanKind,
	commonAttributes: Record<string, string | undefined>,
	now: number,
): { parentSpan: Span; context: Context } {
	const extractedContext = extractIncomingContext(msg);
	const parentSpan = tracer.startSpan(
		sharedState.rootPrefix + spanName,
		{
			attributes: {
				[ATTR_IS_MESSAGE_CREATION]: true,
				[ATTR_SERVICE_NAME]: nodeDefinition.type,
				...commonAttributes,
			},
			kind,
		},
		extractedContext,
	);
	const parentContext = trace.setSpan(context.active(), parentSpan);
	msgSpans.set(msgId, {
		parentSpan,
		spans: new Map(),
		updateTimestamp: now,
		activeSubflowSpanIds: [],
	});
	return { parentSpan, context: parentContext };
}

function activateSubflowSpan(msgId: string, spanId: string): void {
	const record = msgSpans.get(msgId) as MessageSpanRecord | undefined;
	if (!record || record.activeSubflowSpanIds.includes(spanId)) {
		return;
	}
	record.activeSubflowSpanIds.push(spanId);
}

function deactivateSubflowSpan(msgId: string, spanId: string): void {
	const record = msgSpans.get(msgId) as MessageSpanRecord | undefined;
	if (!record) {
		return;
	}
	record.activeSubflowSpanIds = record.activeSubflowSpanIds.filter(
		(activeSpanId) => activeSpanId !== spanId,
	);
}

function resolveParentContext(
	_msgId: string,
	parent: MessageSpanRecord,
): Context {
	const activeSubflowSpanId = parent.activeSubflowSpanIds.at(-1);
	if (activeSubflowSpanId) {
		const subflowSpan = parent.spans.get(activeSubflowSpanId);
		if (subflowSpan) {
			return trace.setSpan(context.active(), subflowSpan);
		}
	}
	return trace.setSpan(context.active(), parent.parentSpan);
}

function storeFakeChildSpan(
	msgId: string,
	spanId: string,
	nodeDefinition: RuntimeNodeDef,
	now: number,
): Span {
	msgSpans.get(msgId)?.spans.set(
		spanId,
		Object.assign(
			{
				attributes: { [ATTR_NODE_TYPE]: nodeDefinition.type },
				_creationTimestamp: now,
			},
			fakeSpan,
		) as unknown as Span,
	);
	return fakeSpan as unknown as Span;
}

function resolveNodeSubflow(
	RED: RuntimeApi,
	nodeDefinition: RuntimeNodeDef,
	runtimeNode: RuntimeRedNodeInstance | undefined,
	flowName: string | undefined,
) {
	const subflowId = getSubflowIdFromType(nodeDefinition.type);
	if (subflowId) {
		return {
			subflowId,
			subflowName:
				resolveSubflowNameById(RED, subflowId) ||
				getSubflowNameFromRuntimeNode(runtimeNode),
			parentFlowId: nodeDefinition.z || runtimeNode?._flow?.id,
			parentFlowName: flowName,
		};
	}
	const containing = getContainingSubflow(RED, nodeDefinition);
	return {
		subflowId: containing?.id,
		subflowName: containing?.name,
		parentFlowId: undefined,
		parentFlowName: undefined,
	};
}

function buildSpanMetadata(
	RED: RuntimeApi,
	msgId: string,
	nodeDefinition: RuntimeNodeDef,
) {
	const nodeName = getResolvedNodeName(RED, nodeDefinition);
	const runtimeNode = getRuntimeNode(RED, nodeDefinition.id);
	const spanName =
		nodeDefinition.type.startsWith("subflow:") && nodeName
			? `${nodeDefinition.type} ${nodeName}`
			: (nodeName ?? nodeDefinition.type);
	const flowName =
		getFlowOrSubflowName(RED, nodeDefinition.z) ||
		getFlowNameFromRuntimeNode(runtimeNode);
	const subflow = resolveNodeSubflow(
		RED,
		nodeDefinition,
		runtimeNode,
		flowName,
	);
	const commonAttributes = buildCommonAttributes(
		msgId,
		nodeDefinition,
		nodeName,
		flowName,
		subflow.subflowId,
		subflow.subflowName,
		subflow.parentFlowId,
		subflow.parentFlowName,
	);
	return { spanName, commonAttributes };
}

function hasExistingChildSpan(
	msgId: string,
	spanId: string,
	parent: MessageSpanRecord | undefined,
): boolean {
	return Boolean(msgSpans.has(msgId) && parent?.spans.has(spanId));
}

function resolveSpanStart(
	tracer: Tracer,
	msg: RuntimeMessage,
	msgId: string,
	nodeDefinition: RuntimeNodeDef,
	metadata: ReturnType<typeof buildSpanMetadata>,
	kind: SpanKind,
	now: number,
	existingParent: MessageSpanRecord | undefined,
): { context: Context; parentSpan?: Span } {
	if (existingParent)
		return { context: resolveParentContext(msgId, existingParent) };
	const created = createAndStoreParentSpan(
		tracer,
		msg,
		msgId,
		metadata.spanName,
		nodeDefinition,
		kind,
		metadata.commonAttributes,
		now,
	);
	pluginLog("debug", `=> Created parent span for ${nodeDefinition.type}`);
	return created;
}

function startChildSpan(
	tracer: Tracer,
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef,
	metadata: ReturnType<typeof buildSpanMetadata>,
	kind: SpanKind,
	ctx: Context,
	now: number,
): Span {
	const localAttributes =
		nodeDefinition.z && nodeDefinition.type
			? parseAttribute(false, msg, nodeDefinition.z, nodeDefinition.type)
			: undefined;
	pluginLog(
		"debug",
		`Local span attributes (start) for ${nodeDefinition.id}, ${nodeDefinition.type}: ${JSON.stringify(localAttributes)}`,
	);
	const span = tracer.startSpan(
		metadata.spanName,
		{
			attributes: {
				[ATTR_CODE_FUNCTION_NAME]: nodeDefinition.type,
				[ATTR_IS_MESSAGE_CREATION]: false,
				...metadata.commonAttributes,
				...localAttributes,
			},
			kind,
		},
		ctx,
	) as Span & { _creationTimestamp: number };
	span._creationTimestamp = now;
	return span;
}

function enrichCreatedSpan(
	span: Span,
	parentSpan: Span | undefined,
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef,
	now: number,
): void {
	const attributes = buildAutoSpanAttributes(msg, nodeDefinition);
	span.setAttributes(attributes);
	if (
		hasHttpServerContext(msg, nodeDefinition) &&
		msg.otelStartTime === undefined
	)
		msg.otelStartTime = now;
	if (!parentSpan) return;
	parentSpan.setAttributes(attributes);
	if (typeof attributes[ATTR_URL_PATH] === "string") {
		const parent = parentSpan as Span & OTelSpanExtension;
		parent.updateName?.(`${parent.name ?? ""} ${attributes[ATTR_URL_PATH]}`);
	}
}

function storeChildSpan(
	msgId: string,
	spanId: string,
	span: Span,
	nodeDefinition: RuntimeNodeDef,
	now: number,
): void {
	const parent = msgSpans.get(msgId);
	parent?.spans.set(spanId, span);
	if (!parent) return;
	parent.updateTimestamp = now;
	const currentType = nodeDefinition.type;
	if (currentType && isSubflowNodeType(currentType))
		activateSubflowSpan(msgId, spanId);
}

/**
 * Create a span for this node and message
 * @param {RuntimeApi} RED Node-RED runtime object
 * @param {Tracer} tracer Tracer used for creating spans
 * @param {RuntimeMessage} msg Complete message data
 * @param {NodeDef} nodeDefinition Current node definition
 * @param {boolean} isNotTraced Is the node should be traced?
 * @returns {Span|undefined} Created span
 */
function createSpan(
	RED: RuntimeApi,
	tracer: Tracer,
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef | undefined,
	_node: RuntimeRedNodeInstance | null,
	isNotTraced: boolean,
): Span | undefined {
	if (!nodeDefinition) return;
	try {
		const msgId = getMsgId(msg);
		if (msgId === undefined) return;
		const spanId = getSpanId(msg, nodeDefinition);
		const existingParent = msgSpans.get(msgId);
		if (hasExistingChildSpan(msgId, spanId, existingParent)) return;
		const metadata = buildSpanMetadata(RED, msgId, nodeDefinition);
		const now = Date.now();
		const kind = resolveSpanKind(nodeDefinition.type);
		if (isNotTraced && !existingParent) {
			pluginLog(
				"debug",
				`=> Skipped span creation for excluded or non-included root node ${nodeDefinition.type}`,
			);
			return;
		}
		const start = resolveSpanStart(
			tracer,
			msg,
			msgId,
			nodeDefinition,
			metadata,
			kind,
			now,
			existingParent,
		);
		if (isNotTraced)
			return storeFakeChildSpan(msgId, spanId, nodeDefinition, now);
		const span = startChildSpan(
			tracer,
			msg,
			nodeDefinition,
			metadata,
			kind,
			start.context,
			now,
		);
		enrichCreatedSpan(span, start.parentSpan, msg, nodeDefinition, now);
		pluginLog("debug", `=> Created span for ${nodeDefinition.type}`);
		storeChildSpan(msgId, spanId, span, nodeDefinition, now);
		return span;
	} catch (error) {
		pluginLog("error", "An error occurred during span creation", error);
	}
}

function canRecordHttpResponseMetrics(
	msgId: string,
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef,
): boolean {
	if (!shouldHandleTerminalHttpResponse(msg, nodeDefinition)) return false;
	if (!hasHttpResponseContext(msg)) return false;
	if (completedHttpMetricsMsgIds.has(msgId) || msg.otelHttpMetricsRecorded)
		return false;
	return true;
}

function httpMetricAttributes(
	msg: RuntimeMessage,
): Record<string, string | number> {
	return {
		[ATTR_HTTP_RESPONSE_STATUS_CODE]: msg.res?._res?.statusCode ?? 0,
		[ATTR_HTTP_REQUEST_METHOD]: msg.req?.method ?? "",
		[ATTR_URL_PATH]: msg.req?.path ?? "",
	};
}

function recordHttpResponseMetricsIfNeeded(
	msgId: string,
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef,
	parentSpan?: Span,
): void {
	if (!canRecordHttpResponseMetrics(msgId, msg, nodeDefinition)) return;
	const histogram = sharedState.metrics.requestDuration;
	if (!histogram || !msg.otelStartTime) return;
	const duration = Date.now() - msg.otelStartTime;
	const metricContext = parentSpan
		? trace.setSpan(context.active(), parentSpan)
		: context.active();
	histogram.record(duration, httpMetricAttributes(msg), metricContext);
	completedHttpMetricsMsgIds.set(msgId, Date.now());
	msg.otelHttpMetricsRecorded = true;
}

function resolveSpanContextForEnd(
	msgId: string,
	msgSpanId: string,
):
	| {
			parent: {
				parentSpan: Span;
				spans: Map<string, Span>;
				updateTimestamp: number;
			};
			span: Span | undefined;
	  }
	| undefined {
	if (!msgSpans.has(msgId) || !msgSpans.get(msgId)?.spans.has(msgSpanId)) {
		return undefined;
	}
	const parent = msgSpans.get(msgId);
	if (!parent) {
		return undefined;
	}
	return { parent, span: parent.spans.get(msgSpanId) };
}

function applyClientResponseAttributes(
	span: Span | undefined,
	msg: RuntimeMessage,
): void {
	if (typeof msg.statusCode !== "number" && !msg.responseUrl) {
		return;
	}
	const statusCode = msg.statusCode;
	if (typeof statusCode === "number") {
		span?.setAttribute(ATTR_HTTP_RESPONSE_STATUS_CODE, statusCode);
		if (statusCode >= 400) {
			span?.setStatus({ code: SpanStatusCode.ERROR });
		} else if (statusCode >= 200 && statusCode < 300) {
			span?.setStatus({ code: SpanStatusCode.OK });
		}
	}
	if (!msg.responseUrl) {
		return;
	}
	try {
		const url = new URL(msg.responseUrl);
		span?.setAttribute(ATTR_URL_PATH, url.pathname);
		span?.setAttribute(ATTR_SERVER_ADDRESS, url.hostname);
		span?.setAttribute(ATTR_SERVER_PORT, url.port);
		span?.setAttribute(ATTR_URL_SCHEME, url.protocol.replace(":", ""));
	} catch (_error) {}
}

function applyHttpRequestTimeoutError(
	RED: RuntimeApi,
	span: Span | undefined,
	parent: { parentSpan: Span },
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef,
): boolean {
	if (normalizeNodeType(nodeDefinition.type) !== "http request") {
		return false;
	}
	const input = takeHttpRequestInput(msg, nodeDefinition);
	const emittedTimeoutOutput = takeHttpRequestTimeoutOutput(
		msg,
		nodeDefinition,
	);
	const errorCode = msg.statusCode;
	if (errorCode !== "ETIMEDOUT" && errorCode !== "ESOCKETTIMEDOUT") {
		return false;
	}
	if (
		!emittedTimeoutOutput &&
		input &&
		input.statusCode === errorCode &&
		input.payload === msg.payload
	) {
		return false;
	}

	span?.setAttribute("error.type", errorCode);
	const parseTimeout = (value: unknown): number | undefined => {
		if (typeof value !== "number" && typeof value !== "string") {
			return undefined;
		}
		const timeout = Number(value);
		return Number.isFinite(timeout) && timeout >= 1 ? timeout : undefined;
	};
	const requestTimeout =
		parseTimeout(msg.requestTimeout) ??
		parseTimeout(
			getRuntimeNode(RED, nodeDefinition.id ?? "")?.reqTimeout,
		);
	if (requestTimeout !== undefined) {
		span?.setAttribute("http.request.timeout", requestTimeout);
	}

	const message = "HTTP request timed out";
	const exception = new Error(message);
	exception.name = "TimeoutError";
	span?.recordException(exception);
	span?.setStatus({ code: SpanStatusCode.ERROR, message });
	parent.parentSpan.setStatus({ code: SpanStatusCode.ERROR });
	return true;
}

function applyErrorToSpan(
	span: Span | undefined,
	parent: { parentSpan: Span },
	error: unknown,
	msg: RuntimeMessage,
): boolean {
	if (!error) {
		return false;
	}
	const exception = msg.error ?? error;
	if (exception instanceof Error || typeof exception === "string") {
		span?.recordException(exception);
	} else {
		span?.recordException(stringifyLogBody(exception));
	}
	span?.setStatus({
		code: SpanStatusCode.ERROR,
		message:
			exception instanceof Error
				? exception.message
				: typeof (exception as { message?: unknown })?.message === "string"
					? (exception as { message: string }).message
					: stringifyLogBody(exception),
	});
	parent.parentSpan.setStatus({ code: SpanStatusCode.ERROR });
	return true;
}

function applyLocalEndAttributes(
	span: Span | undefined,
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef,
): void {
	const localAttributes = parseAttribute(
		true,
		msg,
		nodeDefinition.z,
		nodeDefinition.type,
	);
	if (localAttributes === undefined) {
		return;
	}
	for (const [key, value] of Object.entries(localAttributes)) {
		span?.setAttribute(key, value);
	}
	pluginLog(
		"debug",
		`Local span attributes (end) for ${nodeDefinition.id}, ${nodeDefinition.type}: ${JSON.stringify(localAttributes)}`,
	);
}

function completedHttpStatus(
	statusCode: number,
	hasError: boolean,
): SpanStatusCode | undefined {
	if (statusCode >= 400) return SpanStatusCode.ERROR;
	if (statusCode >= 200 && statusCode < 300 && !hasError)
		return SpanStatusCode.OK;
	return undefined;
}

function applyServerResponseStatus(
	parentSpan: Span,
	span: Span | undefined,
	statusCode: unknown,
	hasError: boolean,
): void {
	if (typeof statusCode !== "number") return;
	const status = completedHttpStatus(statusCode, hasError);
	if (status !== undefined) {
		span?.setStatus({ code: status });
		parentSpan.setStatus({ code: status });
	}
	span?.setAttribute(ATTR_HTTP_RESPONSE_STATUS_CODE, statusCode);
	parentSpan.setAttribute(ATTR_HTTP_RESPONSE_STATUS_CODE, statusCode);
}

function applyHttpResponseCompletion(
	msgId: string,
	parent: { parentSpan: Span; spans: Map<string, Span> },
	span: Span | undefined,
	msg: RuntimeMessage,
	nodeDefinition: RuntimeNodeDef,
	hasError: boolean,
): void {
	if (!shouldHandleTerminalHttpResponse(msg, nodeDefinition)) return;
	if (!hasHttpResponseContext(msg)) return;
	if (completedHttpResponseMsgIds.has(msgId)) return;
	applyServerResponseStatus(
		parent.parentSpan,
		span,
		msg.res?._res?.statusCode,
		hasError,
	);
	completedHttpResponseMsgIds.set(msgId, Date.now());
}

function hasActiveNonOrphanChildSpan(
	parent: { spans: Map<string, Span> },
	currentSpanCreationTimestamp: number | undefined,
): boolean {
	for (const [, childSpan] of parent.spans) {
		const childSpanExt = childSpan as Span & {
			attributes?: Record<string, unknown>;
			_creationTimestamp?: number;
		};
		const childNodeType = childSpanExt.attributes?.[ATTR_NODE_TYPE];
		if (typeof childNodeType !== "string") {
			// Keep parent active when child span metadata is missing/unknown.
			// This avoids cleanup crashes and prevents prematurely ending the parent span.
			return true;
		}
		if (
			!ORPHAN_NODE_TYPES.includes(childNodeType) ||
			(childSpanExt._creationTimestamp ?? 0) >
				(currentSpanCreationTimestamp ?? 0)
		) {
			return true;
		}
	}
	return false;
}

function cleanupOrphanSpansIfNeeded(
	msgId: string,
	parent: { parentSpan: Span; spans: Map<string, Span> },
	currentSpanCreationTimestamp: number | undefined,
): void {
	if (hasActiveNonOrphanChildSpan(parent, currentSpanCreationTimestamp)) {
		return;
	}
	for (const [orphanSpanId] of parent.spans) {
		pluginLog("debug", `Orphan span to delete: ${orphanSpanId}`);
		parent.spans.delete(orphanSpanId);
	}
	pluginLog(
		"debug",
		`Parent span "${(parent.parentSpan as Span & OTelSpanExtension).name ?? ""}" no longer has child span, ending`,
	);
	try {
		parent.parentSpan.end();
	} catch (error) {
		pluginLog("warn", "Failed to end parent span during orphan cleanup", error);
	}
	msgSpans.delete(msgId);
	completedHttpMetricsMsgIds.delete(msgId);
	completedHttpResponseMsgIds.delete(msgId);
}

function applyEndFlowName(
	RED: RuntimeApi,
	nodeDefinition: RuntimeNodeDef,
	span: Span | undefined,
): void {
	const runtimeNode = getRuntimeNode(RED, nodeDefinition.id);
	const flowName =
		getFlowOrSubflowName(RED, nodeDefinition.z) ||
		getFlowNameFromRuntimeNode(runtimeNode);
	if (flowName) span?.setAttribute(ATTR_FLOW_NAME, flowName);
}

function endChildSpan(span: Span | undefined): void {
	try {
		span?.end();
	} catch (error) {
		pluginLog("warn", "An error occurred while ending child span", error);
	}
}

/**
 * Ends the span for this node and message
 * @param {RuntimeApi} RED Node-RED runtime object
 * @param {RuntimeMessage} msg Complete message data
 * @param {unknown} error Any error encountered
 * @param {NodeDef} nodeDefinition Current node definition
 */
function endSpan(
	RED: RuntimeApi,
	msg: RuntimeMessage,
	error: unknown,
	nodeDefinition: RuntimeNodeDef | undefined,
): void {
	if (!nodeDefinition) {
		return;
	}
	try {
		const msgId = getMsgId(msg);
		if (!msgId) {
			return;
		}
		const parentSpan = msgSpans.get(msgId)?.parentSpan;
		const msgSpanId = getSpanId(msg, nodeDefinition);
		const spanContext = resolveSpanContextForEnd(msgId, msgSpanId);
		recordHttpResponseMetricsIfNeeded(msgId, msg, nodeDefinition, parentSpan);
		if (!spanContext) {
			return;
		}
		const { parent, span } = spanContext;
		applyEndFlowName(RED, nodeDefinition, span);
		applyClientResponseAttributes(span, msg);
		const hasTimeoutError = applyHttpRequestTimeoutError(
			RED,
			span,
			parent,
			msg,
			nodeDefinition,
		);
		const hasError =
			hasTimeoutError || applyErrorToSpan(span, parent, error, msg);
		applyLocalEndAttributes(span, msg, nodeDefinition);
		applyHttpResponseCompletion(
			msgId,
			parent,
			span,
			msg,
			nodeDefinition,
			hasError,
		);
		endChildSpan(span);
		const currentSpanCreationTimestamp = (span as Span & OTelSpanExtension)
			?._creationTimestamp;
		pluginLog(
			"debug",
			`==> Ended span for ${nodeDefinition.id} ${nodeDefinition.type}`,
		);
		parent.spans.delete(msgSpanId);
		deactivateSubflowSpan(msgId, msgSpanId);
		parent.updateTimestamp = Date.now();
		cleanupOrphanSpansIfNeeded(msgId, parent, currentSpanCreationTimestamp);
	} catch (error) {
		pluginLog("error", "An error occurred during span ending", error);
	}
}

function applyResolvedRuntimeConfig(resolvedConfig: ResolvedOTELConfig): void {
	sharedState.logLevel = resolvedConfig.logLevel;
	sharedState.rootPrefix = resolvedConfig.rootPrefix;
	sharedState.timeout = normalizeTimeoutMs(resolvedConfig.timeout);
	sharedState.attributeMappings = sanitizeAttributeMappings(
		resolvedConfig.attributeMappings,
	);
	sharedState.traceContextHeaderAliasesList = splitCsv(
		resolvedConfig.traceContextHeaderAliases,
	);
	sharedState.excludedNodeTypesList = splitCsv(
		resolvedConfig.excludedNodeTypes,
	).map(normalizeNodeType);
	sharedState.includedNodeTypesList = splitCsv(
		resolvedConfig.includedNodeTypes,
	).map(normalizeNodeType);
	sharedState.propagateHeaderNodeTypesList = splitCsv(
		resolvedConfig.propagateHeaderNodeTypes,
	).map(normalizeNodeType);
	sharedState.flowEventLogsEnabled = resolvedConfig.flowEventLogsEnabled;
}

function createCommonResource(serviceName: string): Resource {
	return resourceFromAttributes({
		[ATTR_SERVICE_NAME]: serviceName,
		[ATTR_HOST_NAME]: os.hostname(),
	});
}

function isAlreadyRegisteredError(error: unknown): boolean {
	const message =
		error instanceof Error ? error.message : error ? String(error) : "";
	return /already\s+registered/i.test(message);
}

function initializeTracerProvider(
	commonResource: Resource,
	tracesEnabled: boolean,
	tracesProtocol: "grpc" | "proto" | "http",
	url: string | undefined,
): void {
	if (sharedState.provider || !tracesEnabled || !url) {
		return;
	}
	let spanProcessor: BatchSpanProcessor;
	if (tracesProtocol === "grpc") {
		const {
			OTLPTraceExporter,
		} = require("@opentelemetry/exporter-trace-otlp-grpc");
		spanProcessor = new BatchSpanProcessor(new OTLPTraceExporter({ url }));
	} else if (tracesProtocol === "proto") {
		const {
			OTLPTraceExporter,
		} = require("@opentelemetry/exporter-trace-otlp-proto");
		spanProcessor = new BatchSpanProcessor(new OTLPTraceExporter({ url }));
	} else {
		const {
			OTLPTraceExporter,
		} = require("@opentelemetry/exporter-trace-otlp-http");
		spanProcessor = new BatchSpanProcessor(new OTLPTraceExporter({ url }));
	}
	const provider = new BasicTracerProvider({
		resource: commonResource,
		spanProcessors: [spanProcessor],
	});
	let tracerRegistered = true;
	try {
		tracerRegistered = trace.setGlobalTracerProvider(provider);
	} catch (error) {
		if (!isAlreadyRegisteredError(error)) {
			throw error;
		}
		tracerRegistered = false;
	}
	if (!tracerRegistered) {
		pluginLog(
			"warn",
			"OpenTelemetry tracer provider is already configured globally; using local tracer provider for this node.",
		);
	}
	sharedState.provider = provider;
	sharedState.tracer = provider.getTracer(name, version);
}

function initializeMeterProvider(
	commonResource: Resource,
	metricsEnabled: boolean,
	metricsProtocol: "grpc" | "proto" | "http",
	metricsUrl: string | undefined,
): void {
	if (sharedState.meterProvider || !metricsEnabled || !metricsUrl) {
		return;
	}
	const metricExporter =
		metricsProtocol === "grpc"
			? (() => {
					const {
						OTLPMetricExporter,
					} = require("@opentelemetry/exporter-metrics-otlp-grpc");
					return new OTLPMetricExporter({ url: metricsUrl });
				})()
			: metricsProtocol === "proto"
				? (() => {
						const {
							OTLPMetricExporter,
						} = require("@opentelemetry/exporter-metrics-otlp-proto");
						return new OTLPMetricExporter({ url: metricsUrl });
					})()
				: (() => {
						const {
							OTLPMetricExporter,
						} = require("@opentelemetry/exporter-metrics-otlp-http");
						return new OTLPMetricExporter({ url: metricsUrl });
					})();
	const metricReader = new PeriodicExportingMetricReader({
		exporter: metricExporter,
		exportIntervalMillis: 60000,
	});
	const meterProvider = new MeterProvider({
		resource: commonResource,
		readers: [metricReader],
	});
	let meterRegistered = true;
	try {
		meterRegistered = metrics.setGlobalMeterProvider(meterProvider);
	} catch (error) {
		if (!isAlreadyRegisteredError(error)) {
			throw error;
		}
		meterRegistered = false;
	}
	if (!meterRegistered) {
		pluginLog(
			"warn",
			"OpenTelemetry meter provider is already configured globally; using local meter provider for this node.",
		);
	}
	sharedState.meterProvider = meterProvider;
	const meter = meterProvider.getMeter(name, version);
	sharedState.metrics.requestDuration = meter.createHistogram(
		"http.server.duration",
		{
			description: "Duration of HTTP server requests in milliseconds",
			unit: "ms",
		},
	);
}

function initializeLoggerProvider(
	commonResource: Resource,
	logsEnabled: boolean,
	logsProtocol: "grpc" | "proto" | "http",
	logsUrl: string | undefined,
): void {
	if (sharedState.loggerProvider || !logsEnabled || !logsUrl) {
		return;
	}
	const logExporter =
		logsProtocol === "grpc"
			? (() => {
					const {
						OTLPLogExporter,
					} = require("@opentelemetry/exporter-logs-otlp-grpc");
					return new OTLPLogExporter({ url: logsUrl });
				})()
			: logsProtocol === "proto"
				? (() => {
						const {
							OTLPLogExporter,
						} = require("@opentelemetry/exporter-logs-otlp-proto");
						return new OTLPLogExporter({ url: logsUrl });
					})()
				: (() => {
						const {
							OTLPLogExporter,
						} = require("@opentelemetry/exporter-logs-otlp-http");
						return new OTLPLogExporter({ url: logsUrl });
					})();
	const loggerProvider = new LoggerProvider({
		resource: commonResource,
		processors: [new BatchLogRecordProcessor({ exporter: logExporter })],
	});
	let selectedLoggerProvider: unknown;
	try {
		selectedLoggerProvider = logs.setGlobalLoggerProvider(loggerProvider);
	} catch (error) {
		if (!isAlreadyRegisteredError(error)) {
			throw error;
		}
		selectedLoggerProvider = logs.getLoggerProvider();
	}
	if (selectedLoggerProvider !== loggerProvider) {
		pluginLog(
			"warn",
			"OpenTelemetry logger provider is already configured globally; using local logger provider for this node.",
		);
	}
	sharedState.loggerProvider = loggerProvider;
	sharedState.logger = loggerProvider.getLogger(name, version);
}

function injectDestinationTraceContext(
	msg: RuntimeMessage,
	destination: RuntimeNodeDef,
	span: Span | undefined,
): void {
	if (
		!span ||
		!sharedState.propagateHeaderNodeTypesList.includes(
			normalizeNodeType(destination.type),
		)
	)
		return;
	const isHttpRequest = normalizeNodeType(destination.type) === "http request";
	const ctx = trace.setSpan(context.active(), span);
	if (isHttpRequest) discardUnchangedNodeRedHttpResponseHeaders(msg);
	resolvePropagationCarriers(msg).forEach((carrier) => {
		clearPropagationFields(carrier);
		propagator.inject(ctx, carrier, defaultTextMapSetter);
		mirrorTraceContextAliases(carrier);
	});
}

function isBranchSource(node: RuntimeNodeDef): boolean {
	return node.type === "switch" || node.type.startsWith("subflow");
}

function endBranchSourceSpan(event: RuntimeHookEvent): void {
	const source = event.source?.node;
	if (!source || !isBranchSource(source)) return;
	const msgId = getMsgId(event.msg);
	const spanId = getSpanId(event.msg, source);
	const parent = msgSpans.get(msgId);
	if (!parent?.spans.has(spanId)) return;
	pluginLog("debug", `Switch or subflow span ${spanId} will be ended`);
	parent.spans.get(spanId)?.end();
	parent.spans.delete(spanId);
	if (isSubflowNodeType(source.type)) deactivateSubflowSpan(msgId, spanId);
}

function registerRuntimeHooks(RED: RuntimeApi): void {
	if (
		!RED.hooks ||
		typeof RED.hooks.add !== "function" ||
		typeof RED.hooks.remove !== "function"
	) {
		pluginLog(
			"warn",
			"Node-RED hooks API is unavailable; runtime hooks were not registered.",
		);
		return;
	}
	RED.hooks.add("onSend.otel", (events: RuntimeHookEvent[]) => {
		if (events.length === 0) {
			return;
		}
		events.forEach((event) => {
			if (event.source?.node) {
				captureHttpStartTimeIfNeeded(event.msg, event.source.node);
				captureHttpRequestTimeoutOutput(event.msg, event.source.node);
			}
			logEvent(RED, null, "1.onSend", event);
			if (sharedState.tracer) {
				createSpan(
					RED,
					sharedState.tracer,
					event.msg,
					event.source?.node as RuntimeNodeDef,
					null,
					shouldSkipNodeType(event.source?.node.type),
				);
			}
		});
	});

	RED.hooks.add("preDeliver.otel", (sendEvent: RuntimeHookEvent) => {
		if (
			sendEvent.source?.node &&
			sharedState.propagateHeaderNodeTypesList.includes(
				normalizeNodeType(sendEvent.source.node.type),
			)
		) {
			listPropagationCarriers(sendEvent.msg).forEach((carrier) => {
				clearPropagationFields(carrier);
			});
			if (
				normalizeNodeType(sendEvent.source.node.type) === "http request" &&
				isTextMapCarrier(sendEvent.msg.headers)
			) {
				refreshNodeRedHttpResponseHeaderHash(sendEvent.msg.headers);
			}
		}
		logEvent(RED, null, "3.preDeliver", sendEvent);
	});

	RED.hooks.add("postDeliver.otel", (sendEvent: RuntimeHookEvent) => {
		logEvent(RED, null, "4.postDeliver", sendEvent);
		if (!sharedState.tracer || !sendEvent.destination?.node) return;
		const destination = sendEvent.destination.node;
		const span = createSpan(
			RED,
			sharedState.tracer,
			sendEvent.msg,
			destination,
			null,
			shouldSkipNodeType(destination.type),
		);
		injectDestinationTraceContext(sendEvent.msg, destination, span);
		endBranchSourceSpan(sendEvent);
	});

	RED.hooks.add("postReceive.otel", (sendEvent: RuntimeHookEvent) => {
		logEvent(RED, null, "6.postReceive", sendEvent);
	});

	RED.hooks.add("onReceive.otel", (receiveEvent: RuntimeHookEvent) => {
		captureHttpRequestInput(
			receiveEvent.msg,
			receiveEvent.destination?.node,
		);
		if (receiveEvent.destination?.node.type === "split") {
			receiveEvent.msg.otelRootMsgId = getMsgId(receiveEvent.msg);
		}
		logEvent(RED, null, "5.onReceive", receiveEvent);
	});

	RED.hooks.add(
		"onComplete.otel",
		(completeEvent: RuntimeHookEvent & { node: { node: RuntimeNodeDef } }) => {
			logEvent(RED, null, "7.onComplete", completeEvent);
			endSpan(
				RED,
				completeEvent.msg,
				completeEvent.error,
				completeEvent.node.node,
			);
		},
	);

	sharedState.hooksRegistered = true;
	pluginLog("info", "OpenTelemetry startup: runtime hooks registered");
	sharedState.intervalId = setInterval(deleteOutdatedMsgSpans, 5000);
}

async function shutdownSignalProviders(): Promise<void> {
	unregisterNodeRedLogHandler();
	if (sharedState.provider) {
		await sharedState.provider.shutdown();
		sharedState.provider = null;
	}
	if (sharedState.meterProvider) {
		await sharedState.meterProvider.shutdown();
		sharedState.meterProvider = null;
	}
	if (sharedState.loggerProvider) {
		await sharedState.loggerProvider.shutdown();
		sharedState.loggerProvider = null;
	}
	sharedState.tracer = null;
	sharedState.logger = null;
	sharedState.metrics.requestDuration = null;
}

/**
 * @param {RuntimeApi} RED Node-RED runtime object
 */
module.exports = (RED: RuntimeApi) => {
	let runtimePluginInitialized = false;

	function registerRuntimePluginOnce(
		id: string,
		plugin: RuntimePluginRegistration,
	): void {
		try {
			RED.plugins?.registerPlugin?.(id, plugin);
		} catch (error) {
			if (!isAlreadyRegisteredError(error)) {
				pluginLog(
					"error",
					"Failed to register Node-RED runtime plugin 'opentelemetry-runtime'.",
					error,
				);
				throw error;
			}
			pluginLog(
				"debug",
				"Node-RED runtime plugin already registered; skipping duplicate registration.",
			);
		}
	}
	/**
	 * Initialize the OpenTelemetry system from runtime plugin settings.
	 * @param {OTELConfig} config Optional configuration to override defaults
	 */
	async function initOTEL(
		config: OTELConfig = {},
		nodeRedSettings?: unknown,
	): Promise<void> {
		// get config
		const resolvedConfig = resolveOpenTelemetryConfig(config, nodeRedSettings);
		const {
			url,
			metricsUrl,
			logsUrl,
			tracesProtocol,
			metricsProtocol,
			logsProtocol,
			serviceName,
			tracesEnabled,
			metricsEnabled,
			logsEnabled,
		} = resolvedConfig;
		applyResolvedRuntimeConfig(resolvedConfig);
		pluginLog(
			"info",
			`OpenTelemetry startup config: ${formatStartupConfigSummary(resolvedConfig)}`,
		);
		pluginLog(
			"debug",
			`OpenTelemetry startup endpoints: traces(${tracesProtocol})=${url ? maskUrlCredentials(url) : "disabled"}, metrics(${metricsProtocol})=${metricsUrl ? maskUrlCredentials(metricsUrl) : "disabled"}, logs(${logsProtocol})=${logsUrl ? maskUrlCredentials(logsUrl) : "disabled"}`,
		);
		if (
			sharedState.provider ||
			sharedState.meterProvider ||
			sharedState.loggerProvider
		) {
			pluginLog("debug", "OpenTelemetry startup: replacing existing providers");
			await shutdownSignalProviders();
		}
		const commonResource = createCommonResource(serviceName);
		initializeTracerProvider(
			commonResource,
			tracesEnabled,
			tracesProtocol,
			url,
		);
		initializeMeterProvider(
			commonResource,
			metricsEnabled,
			metricsProtocol,
			metricsUrl,
		);
		initializeLoggerProvider(
			commonResource,
			logsEnabled,
			logsProtocol,
			logsUrl,
		);
		if (sharedState.logger) {
			registerNodeRedLogHandler();
		} else {
			unregisterNodeRedLogHandler();
		}
		if (!sharedState.hooksRegistered) {
			registerRuntimeHooks(RED);
		}
	}

	async function stopOTEL(): Promise<void> {
		if (sharedState.intervalId) {
			clearInterval(sharedState.intervalId);
			sharedState.intervalId = null;
		}
		if (sharedState.hooksRegistered) {
			if (RED.hooks && typeof RED.hooks.remove === "function") {
				OTEL_HOOK_NAMES.forEach((hookName) => {
					RED.hooks.remove(hookName);
				});
			}
			sharedState.hooksRegistered = false;
		}
		msgSpans.clear();
		completedHttpMetricsMsgIds.clear();
		completedHttpResponseMsgIds.clear();
		await shutdownSignalProviders();
	}

	// Support Node-RED 4+ Runtime Plugin.
	if (RED.plugins && typeof RED.plugins.registerPlugin === "function") {
		const applyRuntimeSettings = async (settings: unknown): Promise<void> => {
			try {
				let pluginConfig: OTELConfig = {};
				if (typeof settings === "object" && settings !== null) {
					pluginConfig = settings as OTELConfig;
				}
				await initOTEL(pluginConfig, RED.settings);
				runtimePluginInitialized = true;
			} catch (error) {
				pluginLog(
					"error",
					"OpenTelemetry runtime plugin settings failed.",
					error,
				);
			}
		};

		const shutdownRuntimePlugin = async (): Promise<void> => {
			try {
				if (!runtimePluginInitialized) {
					return;
				}
				await stopOTEL();
				runtimePluginInitialized = false;
			} catch (error) {
				pluginLog(
					"error",
					"OpenTelemetry runtime plugin shutdown failed.",
					error,
				);
			}
		};

		const runtimePlugin = {
			type: "opentelemetry-runtime",
			onadd: async () => {
				await applyRuntimeSettings(
					(RED.settings as { opentelemetry?: OTELConfig } | undefined)
						?.opentelemetry ?? {},
				);
			},
			onremove: async () => {
				await shutdownRuntimePlugin();
			},
		};
		registerRuntimePluginOnce("opentelemetry-runtime", runtimePlugin);
	} else {
		pluginLog(
			"warn",
			"Node-RED runtime plugin API is unavailable; OpenTelemetry runtime plugin was not registered.",
		);
	}
};

module.exports.__test__ = {
	getMsgId,
	getSpanId,
	isPrimitive,
	parseAttribute,
	createSpan,
	endSpan,
	deleteOutdatedMsgSpans,
	setAttributeMappings: (mappings: unknown) => {
		sharedState.attributeMappings = sanitizeAttributeMappings(mappings);
	},
	setTraceContextHeaderAliases: (aliases: unknown) => {
		sharedState.traceContextHeaderAliasesList =
			sanitizeTraceContextHeaderAliases(aliases);
	},
	setTimeout: (timeoutMs: number) => {
		sharedState.timeout = timeoutMs;
	},
	setLogLevel: (value: string) => {
		sharedState.logLevel = resolveLogLevel(value) || DEFAULT_LOG_LEVEL;
	},
	resolveOpenTelemetryConfig,
	ensureSignalPath,
	ensureSignalPathFromGenericEndpoint,
	normalizeGrpcEndpoint,
	normalizeNodeType,
	shouldSkipNodeType,
	parseNodeUrl,
	resolveProtocol,
	resolveLogLevel,
	resolveNodeRedLogLevel,
	parseExporterEnv,
	resolveSignalEnabledFromEnv,
	resolveNodeRedSeverity,
	resolveSpanKind,
	buildAutoSpanAttributes,
	hasHttpServerContext,
	hasHttpResponseContext,
	shouldHandleTerminalHttpResponse,
	isSubflowNodeType,
	getSubflowIdFromType,
	getSubflowEntryById: (RED: RuntimeApi, subflowId: string | undefined) => {
		if (!RED?.nodes || !subflowId) {
			return undefined;
		}
		const flowConfig = RED.nodes.getFlows?.();
		return flowConfig?.flows?.find(
			(entry) => entry.type === "subflow" && entry.id === subflowId,
		);
	},
	resolveSubflowNameById,
	getSubflowNameFromType,
	getContainingSubflow,
	getFlowOrSubflowName,
	maskUrlCredentials,
	formatStartupConfigSummary,
	logEvent,
	pluginLog,
	resolveExtractionCarrier,
	resolvePropagationCarrier,
	resolvePropagationCarriers,
	listPropagationCarriers,
	clearPropagationFields,
	getMsgSpans: () => msgSpans,
	clearInterval: () => {
		if (sharedState.intervalId) {
			clearInterval(sharedState.intervalId);
			sharedState.intervalId = null;
		}
	},
	resetState: () => {
		msgSpans.clear();
		completedHttpMetricsMsgIds.clear();
		completedHttpResponseMsgIds.clear();
		unregisterNodeRedLogHandler();
		sharedState.nodeRedLogApi = null;
		sharedState.logLevel = DEFAULT_LOG_LEVEL;
		sharedState.flowEventLogsEnabled = true;
		sharedState.rootPrefix = "";
		sharedState.timeout = 10;
		sharedState.attributeMappings = [];
		sharedState.traceContextHeaderAliasesList = [];
		sharedState.excludedNodeTypesList = [];
		sharedState.includedNodeTypesList = [];
		sharedState.propagateHeaderNodeTypesList = [];
		sharedState.hooksRegistered = false;
		if (sharedState.intervalId) {
			clearInterval(sharedState.intervalId);
			sharedState.intervalId = null;
		}
		if (sharedState.provider) {
			sharedState.provider.shutdown();
			sharedState.provider = null;
		}
		if (sharedState.meterProvider) {
			sharedState.meterProvider.shutdown();
			sharedState.meterProvider = null;
		}
		if (sharedState.loggerProvider) {
			sharedState.loggerProvider.shutdown();
			sharedState.loggerProvider = null;
		}
		sharedState.tracer = null;
		sharedState.logger = null;
		sharedState.metrics.requestDuration = null;
	},
	getSharedState: () => sharedState,
};
