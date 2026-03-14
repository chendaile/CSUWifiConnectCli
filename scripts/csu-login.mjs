#!/usr/bin/env node

import { chromium } from "playwright-core";

const DEFAULT_PORTAL_URL = "https://portal.csu.edu.cn/a79.htm";
const OPERATOR_ALIASES = {
    campus: "",
    telecom: "@telecomn",
    unicom: "@unicomn",
    mobile: "@cmccn",
};

function parseArgs(argv) {
    const args = {};

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];

        if (arg === "--help" || arg === "-h") {
            args.help = true;
            continue;
        }

        if (arg.startsWith("--no-")) {
            args[arg.slice(5)] = "false";
            continue;
        }

        if (arg.startsWith("--")) {
            const separatorIndex = arg.indexOf("=");
            if (separatorIndex >= 0) {
                args[arg.slice(2, separatorIndex)] = arg.slice(
                    separatorIndex + 1,
                );
                continue;
            }

            const key = arg.slice(2);
            const next = argv[index + 1];
            if (!next || next.startsWith("-")) {
                args[key] = "true";
            } else {
                args[key] = next;
                index += 1;
            }
            continue;
        }

        if (arg === "-u") {
            args.username = argv[index + 1];
            index += 1;
            continue;
        }

        if (arg === "-p") {
            args.password = argv[index + 1];
            index += 1;
            continue;
        }

        if (arg === "-o") {
            args.operator = argv[index + 1];
            index += 1;
        }
    }

    return args;
}

function printHelp() {
    process.stdout.write(
        [
            "Usage:",
            "  csu-connect --username <value> --password <value> [options]",
            "",
            "Required:",
            "  --username, -u        CSU account",
            "  --password, -p        CSU password",
            "  --operator, -o        telecom(电信) | unicom(联通) | mobile(移动)",
            "",
            "Options(正常默认即可):",
            "  --portal-url          Portal URL",
            "  --headless            true | false",
            "  --timeout-ms          Default: 30000",
            "  --slow-mo-ms          Default: 0",
            "  --debug               true | false",
            "  --help, -h            Show this help",
            "",
            "Examples:",
            "  csu-connect -u 8210242217 -p your-password -o unicom",
            "  csu-connect --username 8210242217 --password your-password --operator unicom --headless false",
        ].join("\n") + "\n",
    );
}

function requiredArg(value, name) {
    if (!value) {
        throw new Error(`Missing required argument: --${name}`);
    }
    return value;
}

function readInt(value, fallback, name) {
    if (value === undefined) {
        return fallback;
    }

    const parsed = Number.parseInt(String(value), 10);
    if (Number.isNaN(parsed)) {
        throw new Error(`Invalid integer for --${name}: ${value}`);
    }

    return parsed;
}

function readBool(value, fallback, name) {
    if (value === undefined) {
        return fallback;
    }

    const normalized = String(value).trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) {
        return true;
    }
    if (["0", "false", "no", "off"].includes(normalized)) {
        return false;
    }

    throw new Error(`Invalid boolean for --${name}: ${value}`);
}

function normalizeOperator(rawOperator) {
    const value = (rawOperator || "campus").trim();
    return OPERATOR_ALIASES[value.toLowerCase()] ?? value;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(message) {
    process.stdout.write(`${message}\n`);
}

async function inspectState(page) {
    try {
        return await page.evaluate(() => {
            const online = Boolean(
                window.term && term.online && term.online.result === 1,
            );
            const onlineAccount =
                (window.term &&
                    term.online &&
                    (term.online.uid || term.online.AC)) ||
                (window.term && term.account) ||
                "";

            return {
                title: document.title || "",
                text: document.body
                    ? document.body.innerText.trim().slice(0, 500)
                    : "",
                pageKind: window.page ? page.kind : "",
                online,
                onlineAccount,
                hasLogoutControl: Boolean(
                    document.querySelector(
                        'input[name="logout"], button[onclick*="wc"], input[onclick*="wc"]',
                    ),
                ),
            };
        });
    } catch {
        return {
            title: "",
            text: "",
            pageKind: "",
            online: false,
            onlineAccount: "",
            hasLogoutControl: false,
        };
    }
}

function isOnlineState(state) {
    return state.online || state.pageKind === "pc_1" || state.hasLogoutControl;
}

async function waitForPortalRuntime(page, timeoutMs) {
    await page.waitForFunction(
        () => Boolean(window.page && window.term && window.login),
        { timeout: timeoutMs },
    );
}

async function waitForLoginForm(page, timeoutMs) {
    await page.waitForFunction(
        () => {
            const form =
                document.f1 ||
                Array.from(document.forms).find(
                    (candidate) => candidate.DDDDD && candidate.upass,
                );
            return Boolean(form && form.DDDDD && form.upass);
        },
        { timeout: timeoutMs },
    );
}

async function startLogin(page, credentials) {
    return page.evaluate(({ username, password, operatorValue }) => {
        const form =
            document.f1 ||
            Array.from(document.forms).find(
                (candidate) => candidate.DDDDD && candidate.upass,
            );

        if (!form) {
            return {
                ok: false,
                message:
                    "Login form is not available in the current portal state.",
            };
        }

        form.DDDDD.value = username;
        form.upass.value = password;

        let appliedOperator = "";
        const select = document.querySelector('select[name="ISP_select"]');
        if (select) {
            const option = Array.from(select.options).find((item) => {
                const value = (item.value || "").trim();
                const text = (item.textContent || "").trim();
                return value === operatorValue || text === operatorValue;
            });

            if (option) {
                select.value = option.value;
                select.dispatchEvent(new Event("change", { bubbles: true }));
                appliedOperator =
                    (option.textContent || "").trim() || option.value;
            }
        }

        window.__codexLoginResult = {
            state: "pending",
            appliedOperator,
            computedAccount: "",
        };

        const originalPortalLogin = login.portal_login;
        const originalAlert = window._alert;

        login.portal_login = function wrappedPortalLogin(data, success, fail) {
            const computedAccount =
                data && data.user_account
                    ? data.user_account
                    : login.prefixAccount || "";
            window.__codexLoginResult = {
                state: "pending",
                appliedOperator,
                computedAccount,
            };

            return originalPortalLogin.call(
                this,
                data,
                (json) => {
                    window.__codexLoginResult = {
                        state: "success",
                        appliedOperator,
                        computedAccount,
                        response: json,
                    };
                    success && success(json);
                },
                (json) => {
                    window.__codexLoginResult = {
                        state: "error",
                        appliedOperator,
                        computedAccount,
                        response: json,
                    };
                    fail && fail(json);
                },
            );
        };

        window._alert = function wrappedAlert(message) {
            window.__codexLoginResult = {
                state: "error",
                appliedOperator,
                computedAccount: login.prefixAccount || "",
                message: String(message || ""),
            };
            return originalAlert
                ? originalAlert.apply(this, arguments)
                : undefined;
        };

        ee(1);
        return {
            ok: true,
            appliedOperator,
            computedAccount: login.prefixAccount || "",
        };
    }, credentials);
}

async function readLoginResult(page) {
    try {
        return await page.evaluate(() => window.__codexLoginResult || null);
    } catch {
        return null;
    }
}

async function verifyWithFreshPage(context, portalUrl, timeoutMs) {
    const freshPage = await context.newPage();
    freshPage.setDefaultTimeout(timeoutMs);

    try {
        await freshPage.goto(portalUrl, { waitUntil: "domcontentloaded" });
        await waitForPortalRuntime(freshPage, timeoutMs);
        return await inspectState(freshPage);
    } catch {
        return {
            title: "",
            text: "",
            pageKind: "",
            online: false,
            onlineAccount: "",
            hasLogoutControl: false,
        };
    } finally {
        await freshPage.close().catch(() => {});
    }
}

async function waitForLoginOutcome(page, context, portalUrl, timeoutMs) {
    const deadline = Date.now() + Math.min(timeoutMs, 5000);
    let lastResult = null;

    while (Date.now() < deadline) {
        if (page.isClosed()) {
            return {
                ok: true,
                computedAccount: lastResult?.computedAccount || "",
            };
        }

        const result = await readLoginResult(page);
        if (result) {
            lastResult = result;
            if (result.state === "success") {
                return {
                    ok: true,
                    computedAccount: result.computedAccount || "",
                };
            }
        }

        const state = await inspectState(page);
        if (isOnlineState(state)) {
            return {
                ok: true,
                computedAccount: lastResult?.computedAccount || "",
                onlineAccount: state.onlineAccount || "",
            };
        }

        await sleep(200);
    }

    const freshState = await verifyWithFreshPage(context, portalUrl, timeoutMs);
    if (isOnlineState(freshState)) {
        return {
            ok: true,
            computedAccount: lastResult?.computedAccount || "",
            onlineAccount: freshState.onlineAccount || "",
        };
    }

    return {
        ok: false,
        computedAccount: lastResult?.computedAccount || "",
        response: lastResult?.response || null,
        message:
            lastResult?.message ||
            "Timed out waiting for the portal login flow to finish.",
    };
}

async function closeBrowser(browser) {
    await Promise.race([browser.close().catch(() => {}), sleep(2000)]);
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
        printHelp();
        return;
    }

    const username = requiredArg(args.username, "username");
    const password = requiredArg(args.password, "password");
    const operatorValue = normalizeOperator(args.operator);
    const portalUrl = args["portal-url"] || DEFAULT_PORTAL_URL;
    const headless = readBool(args.headless, true, "headless");
    const debug = readBool(args.debug, false, "debug");
    const timeoutMs = readInt(args["timeout-ms"], 30000, "timeout-ms");
    const slowMo = readInt(args["slow-mo-ms"], 0, "slow-mo-ms");

    const browser = await chromium.launch({ headless, slowMo });

    try {
        const context = await browser.newContext({ ignoreHTTPSErrors: true });
        const page = await context.newPage();
        page.setDefaultTimeout(timeoutMs);

        if (debug) {
            page.on("console", (msg) => {
                const type = msg.type().toUpperCase();
                if (type === "ERROR" || type === "WARNING") {
                    log(`[browser:${type}] ${msg.text()}`);
                }
            });
        }

        log(`Opening portal: ${portalUrl}`);
        await page.goto(portalUrl, { waitUntil: "domcontentloaded" });
        await waitForPortalRuntime(page, timeoutMs);

        const initialState = await inspectState(page);
        if (isOnlineState(initialState)) {
            log(
                `Already online as ${initialState.onlineAccount || "unknown-user"}.`,
            );
            return;
        }

        await waitForLoginForm(page, timeoutMs);

        const prepared = await startLogin(page, {
            username,
            password,
            operatorValue,
        });
        if (!prepared.ok) {
            throw new Error(
                prepared.message || "Failed to start the portal login flow.",
            );
        }

        const outcome = await waitForLoginOutcome(
            page,
            context,
            portalUrl,
            timeoutMs,
        );
        if (!outcome.ok) {
            const finalState = await inspectState(page);
            const reason =
                outcome.message ||
                (outcome.response && outcome.response.msg) ||
                "unknown error";
            throw new Error(
                [
                    `Reason: ${reason}`,
                    `Computed account: ${outcome.computedAccount || prepared.computedAccount || "n/a"}`,
                    `Page kind: ${finalState.pageKind || "unknown"}`,
                    `Visible text: ${finalState.text || "(empty)"}`,
                ].join("\n"),
            );
        }

        log(
            `Login succeeded. Online as ${
                outcome.onlineAccount ||
                outcome.computedAccount ||
                prepared.computedAccount ||
                "unknown-user"
            }.`,
        );
    } finally {
        await closeBrowser(browser);
    }
}

main()
    .then(() => process.exit(0))
    .catch((error) => {
        process.stderr.write(`${error.message}\n`);
        process.exit(1);
    });
