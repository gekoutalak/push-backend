const express = require("express");
const bodyParser = require("body-parser");
const admin = require("firebase-admin");
const { google } = require("googleapis");
const fetch = require("node-fetch");

const app = express();

// ============================================================
// ΏθγΑ RENDER PORT
// ============================================================

const PORT = process.env.PORT || 10000;

// ============================================================
// 🌐 WEB APP
// ============================================================

const WEB_APP_URL =
    "https://apsionikoskarlovasiou-fecff.web.app";

// ============================================================
// ΏθΝΡ CORS
// ============================================================

const allowedOrigins = [
    "https://apsionikoskarlovasiou-fecff.web.app",
    "https://apsionikoskarlovasiou-fecff.firebaseapp.com",
];

app.use((req, res, next) => {
    const origin = req.headers.origin;

    let isAllowed = false;

    // Android / native requests ╧Δ╧Ζ╬╜╬χ╬╕╧Κ╧Γ ╬┤╬╡╬╜ ╬φ╧Θ╬┐╧Ζ╬╜ Origin.
    if (!origin) {
        isAllowed = true;
    }

    // Firebase Hosting.
    if (
        origin &&
        allowedOrigins.includes(origin)
    ) {
        isAllowed = true;
    }

    // Local Flutter Web testing.
    if (
        origin &&
        (
            origin.startsWith("http://localhost:") ||
            origin.startsWith("http://127.0.0.1:")
        )
    ) {
        isAllowed = true;
    }

    if (
        isAllowed &&
        origin
    ) {
        res.setHeader(
            "Access-Control-Allow-Origin",
            origin
        );

        res.setHeader(
            "Vary",
            "Origin"
        );
    }

    res.setHeader(
        "Access-Control-Allow-Headers",
        "Origin, X-Requested-With, Content-Type, Accept, Authorization"
    );

    res.setHeader(
        "Access-Control-Allow-Methods",
        "GET, POST, OPTIONS"
    );

    if (req.method === "OPTIONS") {
        if (isAllowed) {
            return res.sendStatus(204);
        }

        return res.status(403).json({
            success: false,
            error: "Origin not allowed",
        });
    }

    next();
});

// ============================================================
// ΏθΥο JSON BODY
// ============================================================

app.use(
    bodyParser.json({
        limit: "1mb",
    })
);

// ============================================================
// ΏθΦξ FIREBASE SERVICE ACCOUNT
// ============================================================

if (!process.env.SERVICE_ACCOUNT_KEY) {
    throw new Error(
        "╬δ╬╡╬ψ╧Α╬╡╬╣ ╧Ε╬┐ Environment Variable SERVICE_ACCOUNT_KEY"
    );
}

const serviceAccount = JSON.parse(
    process.env.SERVICE_ACCOUNT_KEY
);

admin.initializeApp({
    credential: admin.credential.cert(
        serviceAccount
    ),
});

const db = admin.firestore();

// Internal scheduled presence maintenance. Disabled until explicitly configured.
app.post('/internal/presence-cleanup', async (req, res) => {
    const { handlePresenceCleanup } = require('./presence_cleanup.cjs');
    return handlePresenceCleanup(req, res, {
        db,
        Timestamp: admin.firestore.Timestamp,
        FieldValue: admin.firestore.FieldValue,
        projectId: serviceAccount.project_id,
        secret: process.env.PRESENCE_CLEANUP_SECRET,
        enabled: process.env.PRESENCE_CLEANUP_ENABLED,
        allowDelete: process.env.PRESENCE_CLEANUP_ALLOW_DELETE,
    });
});

// ============================================================
// έζνΎ╕Π WAKE / HEALTH CHECK
// ============================================================

app.get("/", (req, res) => {
    res.status(200).json({
        success: true,
        status: "ok",
        message: "Push backend is awake",
    });
});

app.get("/health", (req, res) => {
    res.status(200).json({
        success: true,
        status: "ok",
    });
});

// ============================================================
// ΏθΣν NORMALIZE ROLE
// ============================================================

function normalizeRole(role) {
    if (!role) {
        return "";
    }

    const value = role
        .toString()
        .trim()
        .toLowerCase();

    switch (value) {
        case "╬▒╬╕╬╗╬╖╧Ε╬χ╧Γ":
        case "╬▒╬╕╬╗╬χ╧Ε╧Β╬╣╬▒":
        case "αθλητής":
        case "αθλήτρια":
        case "athlete":
            return "athlete";

        case "╬│╬┐╬╜╬φ╬▒╧Γ":
        case "γονέας":
        case "parent":
            return "parent";

        case "╧Α╧Β╬┐╧Α╬┐╬╜╬╖╧Ε╬χ╧Γ":
        case "προπονητής":
        case "coach":
            return "coach";

        case "╬φ╧Η╬┐╧Β╬┐╧Γ":
        case "έφορος":
        case "eforos":
            return "eforos";

        case "╬┤╬╣╬▒╧Θ╬╡╬╣╧Β╬╣╧Δ╧Ε╬χ╧Γ":
        case "διαχειριστής":
        case "admin":
            return "admin";

        case "╬╡╧Α╬╣╧Δ╬║╬φ╧Α╧Ε╬╖╧Γ":
        case "επισκέπτης":
        case "visitor":
        case "guest":
            return "visitor";

        case "pending":
            return "pending";

        default:
            return value;
    }
}

// ============================================================
// ΏθΠΡ USER CATEGORIES
// ============================================================

function getUserCategories(userData) {
    const categories = new Set();

    const rawCategories =
        userData.categories;

    if (Array.isArray(rawCategories)) {
        for (const category of rawCategories) {
            if (
                category !== null &&
                category !== undefined &&
                category.toString().trim()
            ) {
                categories.add(
                    category.toString().trim()
                );
            }
        }
    }

    const mainCategory =
        userData.mainCategory
            ?.toString()
            .trim();

    if (mainCategory) {
        categories.add(mainCategory);
    }

    const oldCategory =
        userData.category
            ?.toString()
            .trim();

    if (oldCategory) {
        categories.add(oldCategory);
    }

    return Array.from(categories);
}

// ============================================================
// ΏθΦΣ FIREBASE ACCESS TOKEN FOR FCM
// ============================================================

async function getAccessToken() {
    const SCOPES = [
        "https://www.googleapis.com/auth/firebase.messaging",
    ];

    const jwtClient =
        new google.auth.JWT(
            serviceAccount.client_email,
            null,
            serviceAccount.private_key,
            SCOPES
        );

    const tokens =
        await jwtClient.authorize();

    return tokens.access_token;
}

// ============================================================
// ΏθΥ▒ΏθΤ╗ GET ALL DEVICE TOKENS
// ============================================================

function getAllDeviceTokens(data) {
    const tokenSet = new Set();

    function addToken(token) {
        if (
            typeof token === "string" &&
            token.trim().length > 0
        ) {
            tokenSet.add(
                token.trim()
            );
        }
    }

    function addTokenArray(array) {
        if (!Array.isArray(array)) {
            return;
        }

        for (const token of array) {
            addToken(token);
        }
    }

    // ╬ι╬▒╬╗╬╣╧Ν token.
    addToken(data.token);

    // ╬ν╧Β╬φ╧Θ╬┐╬╜ token ╬▒╬╜╬υ ╧Α╬╗╬▒╧Ε╧Η╧Ν╧Β╬╝╬▒.
    addToken(data.webToken);
    addToken(data.androidToken);

    // ╬ι╬┐╬╗╬╗╬▒╧Α╬╗╬υ tokens.
    addTokenArray(data.tokens);
    addTokenArray(data.webTokens);
    addTokenArray(data.androidTokens);

    return Array.from(tokenSet);
}

// ============================================================
// 🌐 WEB NOTIFICATION CLICK LINK
// ============================================================

function buildWebPushLink(data) {
    if (
        !data ||
        typeof data !== "object" ||
        Array.isArray(data)
    ) {
        return null;
    }

    const type =
        (data.type || data.pushType || "")
            .toString()
            .trim()
            .toLowerCase();

    const matchId =
        (data.matchId || "")
            .toString()
            .trim();

    if (
        type === "match_availability" &&
        matchId
    ) {
        return (
            `${WEB_APP_URL}/` +
            `?pushType=match_availability` +
            `&matchId=${encodeURIComponent(matchId)}`
        );
    }

    return null;
}

// ============================================================
// ΏθΥν SEND ONE FCM MESSAGE
// ============================================================

async function sendFcmMessage({
    accessToken,
    token,
    title,
    body,
    data,
}) {
    const webLink =
        buildWebPushLink(data);

    const message = {
        message: {
            notification: {
                title,
                body,
            },

            token,

            android: {
                priority: "high",
            },

            webpush: {
                headers: {
                    Urgency: "high",
                },
            },
        },
    };

    if (webLink) {
        message.message.webpush.fcm_options = {
            link: webLink,
        };
    }

    // ╬ι╧Β╬┐╬▒╬╣╧Β╬╡╧Ε╬╣╬║╬υ extra data.
    if (
        data &&
        typeof data === "object" &&
        !Array.isArray(data)
    ) {
        const safeData = {};

        for (
            const [key, value]
            of Object.entries(data)
        ) {
            if (
                value !== null &&
                value !== undefined
            ) {
                safeData[key] =
                    value.toString();
            }
        }

        if (
            Object.keys(safeData).length > 0
        ) {
            message.message.data =
                safeData;
        }
    }

    const response =
        await fetch(
            `https://fcm.googleapis.com/v1/projects/${serviceAccount.project_id}/messages:send`,
            {
                method: "POST",

                headers: {
                    Authorization:
                        `Bearer ${accessToken}`,

                    "Content-Type":
                        "application/json",
                },

                body:
                    JSON.stringify(message),
            }
        );

    let result;

    try {
        result =
            await response.json();
    } catch (_) {
        result = {
            error:
                "╬Φ╬╡╬╜ ╬χ╧Ε╬▒╬╜ ╬┤╧Ζ╬╜╬▒╧Ε╬χ ╬╖ ╬▒╬╜╬υ╬│╬╜╧Κ╧Δ╬╖ ╧Ε╬╖╧Γ ╬▒╧Α╬υ╬╜╧Ε╬╖╧Δ╬╖╧Γ FCM",
        };
    }

    return {
        ok: response.ok,
        status: response.status,
        result,
    };
}

// ============================================================
// ΏθΦΡ VERIFY FIREBASE USER
// ============================================================

// Keep backend authorization aligned with Firestore: legacy missing status is
// allowed, pending/rejected and conflicting roles fail closed.
function approvedRecordRole(data) {
    if (!data || !['', 'active'].includes(data.status === undefined ? '' : data.status)) return '';
    const roles = ['admin','eforos','coach','athlete','parent','visitor','pending'];
    const roleMap = new Map([
        ['Διαχειριστής','admin'],['admin','admin'],['Έφορος','eforos'],['eforos','eforos'],
        ['Προπονητής','coach'],['coach','coach'],['Αθλητής','athlete'],['Αθλήτρια','athlete'],['athlete','athlete'],
        ['Γονέας','parent'],['parent','parent'],['Επισκέπτης','visitor'],['visitor','visitor'],['guest','visitor'],['pending','pending']
    ]);
    const legacy = roleMap.get(data.role) || '';
    const normalized = data.normalizedRole === undefined ? '' : data.normalizedRole;
    if (normalized !== '' && (!roles.includes(normalized) || (roles.includes(legacy) && normalized !== legacy))) return '';
    const role = normalized || legacy;
    return roles.includes(role) && role !== 'pending' ? role : '';
}

async function verifyFirebaseUser(
    req,
    res,
    next
) {
    try {
        const authHeader =
            req.headers.authorization || "";

        if (
            !authHeader.startsWith(
                "Bearer "
            )
        ) {
            return res
                .status(401)
                .json({
                    success: false,
                    error:
                        "╬Φ╬╡╬╜ ╧Ζ╧Α╬υ╧Β╧Θ╬╡╬╣ ╬φ╬│╬║╧Ζ╧Β╬┐ token ╧Δ╧Ξ╬╜╬┤╬╡╧Δ╬╖╧Γ.",
                });
        }

        const idToken =
            authHeader
                .substring(7)
                .trim();

        if (!idToken) {
            return res
                .status(401)
                .json({
                    success: false,
                    error:
                        "╬γ╬╡╬╜╧Ν token ╧Δ╧Ξ╬╜╬┤╬╡╧Δ╬╖╧Γ.",
                });
        }

        const decodedToken =
            await admin
                .auth()
                .verifyIdToken(idToken, true);

        const uid =
            decodedToken.uid;

        const userDoc =
            await db
                .collection("users")
                .doc(uid)
                .get();

        if (!userDoc.exists) {
            return res
                .status(403)
                .json({
                    success: false,
                    error:
                        "╬Φ╬╡╬╜ ╬▓╧Β╬φ╬╕╬╖╬║╬╡ ╬┐ ╧Θ╧Β╬χ╧Δ╧Ε╬╖╧Γ ╧Δ╧Ε╬┐ Firestore.",
                });
        }

        const userData =
            userDoc.data() || {};
        const role = approvedRecordRole(userData);
        if (!role || decodedToken.firebase?.sign_in_provider === 'anonymous') {
            return res.status(403).json({success:false,error:'Ο λογαριασμός δεν έχει ενεργό εγκεκριμένο ρόλο.'});
        }

        req.authUser = {
            uid,
            email:
                decodedToken.email || "",
            data:
                userData,
            role,
        };

        next();
    } catch (error) {
        console.error(
            "VERIFY USER ERROR:",
            error
        );

        return res
            .status(401)
            .json({
                success: false,
                error:
                    "╬Σ╧Α╬┐╧Ε╧Ζ╧Θ╬ψ╬▒ ╬╡╧Α╬╣╬▓╬╡╬▓╬▒╬ψ╧Κ╧Δ╬╖╧Γ ╧Θ╧Β╬χ╧Δ╧Ε╬╖.",
                details:
                    error.message,
            });
    }
}

// ============================================================
// ΏθΦΡ STAFF ONLY
// ============================================================

async function requireStaff(
    req,
    res,
    next
) {
    await verifyFirebaseUser(
        req,
        res,
        () => {
            const role =
                req.authUser?.role || "";

            if (
                role !== "admin" &&
                role !== "eforos" &&
                role !== "coach"
            ) {
                return res
                    .status(403)
                    .json({
                        success: false,
                        error:
                            "╬Ω ╬╗╬╡╬╣╧Ε╬┐╧Ζ╧Β╬│╬ψ╬▒ ╬╡╧Α╬╣╧Ε╧Β╬φ╧Α╬╡╧Ε╬▒╬╣ ╬╝╧Ν╬╜╬┐ ╧Δ╬╡ ╬Φ╬╣╬▒╧Θ╬╡╬╣╧Β╬╣╧Δ╧Ε╬χ, ╬Ι╧Η╬┐╧Β╬┐ ╬χ ╬ι╧Β╬┐╧Α╬┐╬╜╬╖╧Ε╬χ.",
                    });
            }

            next();
        }
    );
}

// ============================================================
// ΏθΦΡ ADMIN ONLY
// ============================================================

async function requireAdmin(
    req,
    res,
    next
) {
    await verifyFirebaseUser(
        req,
        res,
        () => {
            const role =
                req.authUser?.role || "";

            if (role !== "admin") {
                return res
                    .status(403)
                    .json({
                        success: false,
                        error:
                            "╬Ω ╬╗╬╡╬╣╧Ε╬┐╧Ζ╧Β╬│╬ψ╬▒ ╬╡╧Α╬╣╧Ε╧Β╬φ╧Α╬╡╧Ε╬▒╬╣ ╬╝╧Ν╬╜╬┐ ╧Δ╧Ε╬┐╬╜ ╬Φ╬╣╬▒╧Θ╬╡╬╣╧Β╬╣╧Δ╧Ε╬χ.",
                    });
            }

            next();
        }
    );
}

// ============================================================
// ΏθΦΦ SEND PUSH BY ROLE / CATEGORY
// ============================================================

app.post(
    "/send-notification",
    requireStaff,
    async (req, res) => {
        const {
            title,
            body,
            roles,
            categories,
            data,
        } = req.body;

        if (
            !title ||
            !body ||
            !Array.isArray(roles) ||
            roles.length === 0
        ) {
            return res
                .status(400)
                .json({
                    success: false,
                    error:
                        "╬δ╬╡╬ψ╧Α╬┐╧Ζ╬╜ ╧Α╬╡╬┤╬ψ╬▒ ╬χ ╬╗╬υ╬╕╬┐╧Γ ╬╝╬┐╧Β╧Η╬χ.",
                });
        }

        if (
            categories !== undefined &&
            (
                !Array.isArray(categories) ||
                categories.some(
                    (category) =>
                        typeof category !== "string" ||
                        category.trim().length === 0
                )
            )
        ) {
            return res.status(400).json({
                success: false,
                error: "Invalid categories filter.",
            });
        }

        try {
            console.log(
                "========================================"
            );

            console.log(
                "ΏθΦΦ ╬ζ╬φ╬▒ Push ╬╡╬╣╬┤╬┐╧Α╬┐╬ψ╬╖╧Δ╬╖"
            );

            console.log(
                "╬ν╬ψ╧Ε╬╗╬┐╧Γ:",
                title
            );

            console.log(
                "╬κ╧Ν╬╗╬┐╬╣:",
                roles
            );

            console.log(
                "╬γ╬▒╧Ε╬╖╬│╬┐╧Β╬ψ╬╡╧Γ:",
                categories || []
            );

            const accessToken =
                await getAccessToken();

            const tokensSnapshot =
                await db
                    .collection(
                        "deviceTokens"
                    )
                    .get();

            const usersRef =
                db.collection("users");

            const normalizedRoles =
                roles.map(
                    normalizeRole
                );

            const selectedCategories =
                Array.isArray(categories)
                    ? categories
                        .map(
                            (item) =>
                                item
                                    .toString()
                                    .trim()
                        )
                        .filter(Boolean)
                    : [];

            let matchedUsers = 0;
            let usersWithTokens = 0;
            let totalTokens = 0;
            let successCount = 0;
            let failureCount = 0;

            const errors = [];

            for (
                const tokenDoc
                of tokensSnapshot.docs
            ) {
                const userId =
                    tokenDoc.id;

                const tokenData =
                    tokenDoc.data() || {};

                const userDoc =
                    await usersRef
                        .doc(userId)
                        .get();

                if (!userDoc.exists) {
                    continue;
                }

                const userData =
                    userDoc.data() || {};

                const normalizedUserRole =
                    normalizeRole(
                        userData.normalizedRole ||
                        userData.role
                    );

                if (
                    !normalizedRoles.includes(
                        normalizedUserRole
                    )
                ) {
                    continue;
                }

                // ╬Σ╬╜ ╬╢╬╖╧Ε╬χ╬╕╬╖╬║╬▒╬╜ ╧Δ╧Ζ╬│╬║╬╡╬║╧Β╬╣╬╝╬φ╬╜╬╡╧Γ
                // ╬║╬▒╧Ε╬╖╬│╬┐╧Β╬ψ╬╡╧Γ ╬▒╬╕╬╗╬╖╧Ε╧Β╬╣╧Ο╬╜.
                if (
                    normalizedUserRole ===
                        "athlete" &&
                    selectedCategories.length >
                        0
                ) {
                    const userCategories =
                        getUserCategories(
                            userData
                        );

                    const categoryMatch =
                        selectedCategories.some(
                            (category) =>
                                userCategories.includes(
                                    category
                                )
                        );

                    if (!categoryMatch) {
                        continue;
                    }
                }

                matchedUsers++;

                const userTokens =
                    getAllDeviceTokens(
                        tokenData
                    );

                if (
                    userTokens.length === 0
                ) {
                    continue;
                }

                usersWithTokens++;

                for (
                    const token
                    of userTokens
                ) {
                    totalTokens++;

                    try {
                        const sendResult =
                            await sendFcmMessage({
                                accessToken,
                                token,
                                title,
                                body,
                                data,
                            });

                        if (
                            sendResult.ok
                        ) {
                            successCount++;
                        } else {
                            failureCount++;

                            errors.push({
                                userId,
                                status:
                                    sendResult.status,
                                error:
                                    sendResult.result,
                            });
                        }
                    } catch (
                        sendError
                    ) {
                        failureCount++;

                        errors.push({
                            userId,
                            error:
                                sendError.message,
                        });
                    }
                }
            }

            return res
                .status(200)
                .json({
                    success:
                        failureCount === 0,

                    matchedUsers,

                    usersWithTokens,

                    totalTokens,

                    sent:
                        successCount,

                    failed:
                        failureCount,

                    errors,
                });
        } catch (error) {
            console.error(
                "SEND NOTIFICATION ERROR:",
                error
            );

            return res
                .status(500)
                .json({
                    success: false,
                    error:
                        "╬Σ╧Α╬┐╧Ε╧Ζ╧Θ╬ψ╬▒ ╬▒╧Α╬┐╧Δ╧Ε╬┐╬╗╬χ╧Γ ╬╡╬╣╬┤╬┐╧Α╬┐╬ψ╬╖╧Δ╬╖╧Γ.",
                    details:
                        error.message,
                });
        }
    }
);

// ============================================================
// ΏθΟψ SEND PUSH TO SPECIFIC USERS
// ============================================================

app.post(
    "/send-notification-users",
    requireStaff,
    async (req, res) => {
        const {
            title,
            body,
            userIds,
            data,
        } = req.body;

        if (
            !title ||
            !body ||
            !Array.isArray(userIds) ||
            userIds.length === 0
        ) {
            return res
                .status(400)
                .json({
                    success: false,
                    error:
                        "╬δ╬╡╬ψ╧Α╬┐╧Ζ╬╜ ╧Ε╬ψ╧Ε╬╗╬┐╧Γ, ╬╝╬χ╬╜╧Ζ╬╝╬▒ ╬χ ╧Α╬▒╧Β╬▒╬╗╬χ╧Α╧Ε╬╡╧Γ.",
                });
        }

        try {
            const uniqueUserIds =
                Array.from(
                    new Set(
                        userIds
                            .map(
                                (uid) =>
                                    uid
                                        ?.toString()
                                        .trim()
                            )
                            .filter(Boolean)
                    )
                );

            if (
                uniqueUserIds.length === 0
            ) {
                return res
                    .status(400)
                    .json({
                        success: false,
                        error:
                            "╬Φ╬╡╬╜ ╧Ζ╧Α╬υ╧Β╧Θ╬┐╧Ζ╬╜ ╬φ╬│╬║╧Ζ╧Β╬┐╬╣ ╧Α╬▒╧Β╬▒╬╗╬χ╧Α╧Ε╬╡╧Γ.",
                    });
            }

            const accessToken =
                await getAccessToken();

            let matchedUsers = 0;
            let usersWithTokens = 0;
            let totalTokens = 0;
            let successCount = 0;
            let failureCount = 0;

            const errors = [];

            for (
                const userId
                of uniqueUserIds
            ) {
                const userDoc =
                    await db
                        .collection("users")
                        .doc(userId)
                        .get();

                if (!userDoc.exists) {
                    errors.push({
                        userId,
                        error:
                            "╬Φ╬╡╬╜ ╬▓╧Β╬φ╬╕╬╖╬║╬╡ user document.",
                    });

                    continue;
                }

                matchedUsers++;

                const tokenDoc =
                    await db
                        .collection(
                            "deviceTokens"
                        )
                        .doc(userId)
                        .get();

                if (!tokenDoc.exists) {
                    continue;
                }

                const userTokens =
                    getAllDeviceTokens(
                        tokenDoc.data() || {}
                    );

                if (
                    userTokens.length === 0
                ) {
                    continue;
                }

                usersWithTokens++;

                for (
                    const token
                    of userTokens
                ) {
                    totalTokens++;

                    try {
                        const sendResult =
                            await sendFcmMessage({
                                accessToken,
                                token,
                                title,
                                body,
                                data,
                            });

                        if (
                            sendResult.ok
                        ) {
                            successCount++;
                        } else {
                            failureCount++;

                            errors.push({
                                userId,
                                status:
                                    sendResult.status,
                                error:
                                    sendResult.result,
                            });
                        }
                    } catch (
                        sendError
                    ) {
                        failureCount++;

                        errors.push({
                            userId,
                            error:
                                sendError.message,
                        });
                    }
                }
            }

            console.log(
                "========================================"
            );

            console.log(
                "ΏθΟψ ╬μ╧Ε╬┐╧Θ╬╡╧Ζ╬╝╬φ╬╜╬╖ ╬╡╬╣╬┤╬┐╧Α╬┐╬ψ╬╖╧Δ╬╖"
            );

            console.log(
                "╬Σ╧Α╬┐╧Δ╧Ε╬┐╬╗╬φ╬▒╧Γ:",
                req.authUser.uid
            );

            console.log(
                "╬κ╧Ν╬╗╬┐╧Γ:",
                req.authUser.role
            );

            console.log(
                "╬π╧Β╬χ╧Δ╧Ε╬╡╧Γ:",
                matchedUsers
            );

            console.log(
                "╬ε╬╡ tokens:",
                usersWithTokens
            );

            console.log(
                "╬Χ╧Α╬╣╧Ε╧Ζ╧Θ╬ψ╬╡╧Γ:",
                successCount
            );

            console.log(
                "╬Σ╧Α╬┐╧Ε╧Ζ╧Θ╬ψ╬╡╧Γ:",
                failureCount
            );

            console.log(
                "========================================"
            );

            return res
                .status(200)
                .json({
                    success:
                        failureCount === 0,

                    matchedUsers,

                    usersWithTokens,

                    totalTokens,

                    sent:
                        successCount,

                    failed:
                        failureCount,

                    errors,
                });
        } catch (error) {
            console.error(
                "SEND NOTIFICATION USERS ERROR:",
                error
            );

            return res
                .status(500)
                .json({
                    success: false,
                    error:
                        "╬Σ╧Α╬┐╧Ε╧Ζ╧Θ╬ψ╬▒ ╧Δ╧Ε╬┐╧Θ╬╡╧Ζ╬╝╬φ╬╜╬╖╧Γ ╬▒╧Α╬┐╧Δ╧Ε╬┐╬╗╬χ╧Γ.",
                    details:
                        error.message,
                });
        }
    }
);

// ============================================================
// ΏθΩΣ DELETE USER
// ============================================================

// All schedule deletions run here through Admin SDK, never direct clients.
function deletionError(status, message) {
    return Object.assign(new Error(message), {httpStatus: status});
}
function validDocumentId(id) {
    return typeof id === 'string' && id.length > 0 && id.length <= 512 &&
        id !== '.' && id !== '..' && !id.includes('/') && !id.includes('\\');
}
function timestampMillis(value) {
    return value && typeof value.toMillis === 'function' ? Math.floor(value.toMillis()) : null;
}
function scheduleDate(data, collection) {
    return collection === 'trainings' ? data.dateTime ?? data.date : data.date ?? data.dateTime;
}
function athensDay(value) {
    const millis = timestampMillis(value);
    if (millis === null) return null;
    return new Intl.DateTimeFormat('en-CA', {timeZone:'Europe/Athens',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(millis));
}
function expectedScheduleRecord(doc, collection, expected) {
    const data = doc.data();
    const date = timestampMillis(scheduleDate(data, collection));
    return doc.exists && date !== null && date === expected.dateMillis &&
        timestampMillis(data.updatedAt) === expected.updatedAtMillis &&
        timestampMillis(data.createdAt) === expected.createdAtMillis &&
        String(data.category ?? '') === expected.category;
}
function protectedScheduleIds(collection, documents, references) {
    const ids = new Set();
    const days = new Set();
    let undatedLegacy = false;
    const training = collection === 'trainings';
    for (const reference of references) {
        const data = reference.data();
        const id = data[training ? 'trainingId' : 'matchId'];
        if (typeof id === 'string' && id.trim()) ids.add(id.trim());
        else if (training) {
            const day = athensDay(data.trainingDateTime ?? data.date ?? data.dateTime);
            if (day === null) undatedLegacy = true;
            else days.add(day);
        }
        if (!training) ids.add(reference.id);
    }
    return documents.filter(doc => {
        const data = doc.data();
        return ids.has(doc.id) || (!training && data.availabilityRequestActive === true) ||
            (training && (undatedLegacy || days.has(athensDay(scheduleDate(data, collection)))));
    }).map(doc => doc.id);
}
async function assertDeletionActor(tx, uid, allowedRoles) {
    const actor = await tx.get(db.collection('users').doc(uid));
    const data = actor.data();
    if (!actor.exists || !allowedRoles.includes(approvedRecordRole(data))) {
        throw deletionError(403, 'Δεν έχετε πλέον δικαίωμα διαγραφής.');
    }
    return data;
}
function sendDeletionError(res, error) {
    if (!error.httpStatus) console.error('GUARDED DELETE ERROR:', error.code || error.name);
    return res.status(error.httpStatus || 500).json({success:false,
        error:error.httpStatus ? error.message : 'Η διαγραφή δεν επιβεβαιώθηκε. Ελέγξτε την κατάσταση πριν επαναλάβετε.'});
}
app.post('/delete-schedule', requireStaff, async (req, res) => {
    const collection = req.body?.collection;
    const records = req.body?.records;
    if (!['trainings','matches'].includes(collection) || !Array.isArray(records) ||
        records.length < 1 || records.length > 50 || records.some(record => !record ||
            !validDocumentId(record.id) || !Number.isSafeInteger(record.dateMillis) ||
            !(record.updatedAtMillis === null || Number.isSafeInteger(record.updatedAtMillis)) ||
            !(record.createdAtMillis === null || Number.isSafeInteger(record.createdAtMillis)) ||
            typeof record.category !== 'string') || new Set(records.map(record => record.id)).size !== records.length) {
        return res.status(400).json({success:false,error:'Μη έγκυρη επιλογή διαγραφής.'});
    }
    try {
        await db.runTransaction(async tx => {
            const actor = await assertDeletionActor(tx, req.authUser.uid, ['admin','eforos','coach']);
            const docs = await Promise.all(records.map(record => tx.get(db.collection(collection).doc(record.id))));
            if (docs.some((doc, index) => !doc.exists || !expectedScheduleRecord(doc, collection, records[index]))) {
                throw deletionError(409, 'Το πρόγραμμα άλλαξε. Κάντε νέα αναζήτηση.');
            }
            const names = collection === 'trainings' ? ['attendance','attendance_sessions'] : ['match_availability_requests'];
            const snapshots = await Promise.all(names.map(name => tx.get(db.collection(name))));
            const references = snapshots.flatMap(snapshot => snapshot.docs);
            const blocked = protectedScheduleIds(collection, docs, references);
            // Old code could delete a request but leave its response subcollection.
            if (collection === 'matches') {
                const responses = await Promise.all(docs.map(doc => tx.get(db.collection('match_availability_requests').doc(doc.id).collection('responses').limit(1))));
                responses.forEach((snapshot, index) => {if (!snapshot.empty) blocked.push(docs[index].id);});
            }
            if (blocked.length) throw deletionError(409, 'Βρέθηκαν συνδεδεμένες παρουσίες, QR ή αιτήματα συμμετοχής. Δεν διαγράφηκε καμία εγγραφή της επιλογής.');
            for (const doc of docs) {
                const data = doc.data();
                tx.delete(doc.ref);
                tx.set(db.collection('audit_logs').doc(), {
                    actorUid:req.authUser.uid, actorRole:approvedRecordRole(actor),
                    actorName:String(actor.fullName || `${actor.firstName || ''} ${actor.lastName || ''}`.trim() || 'Στέλεχος'),
                    action:'delete', entityType:collection === 'trainings' ? 'training' : 'match', entityId:doc.id,
                    entityName:String(data.title || data.opponent || doc.id),
                    description:'Διαγραφή προγράμματος μετά από έλεγχο συνδεδεμένων εγγραφών',
                    before:{category:String(data.category || ''),date:scheduleDate(data,collection)},after:{},changedFields:[],
                    timestamp:admin.firestore.FieldValue.serverTimestamp()
                });
            }
        });
        return res.status(200).json({success:true,deleted:records.length});
    } catch (error) { return sendDeletionError(res,error); }
});

// A historical reference makes account deletion unsafe. Parent/child links
// themselves can be detached, but attendance, finance and responses remain.
function containsUser(data, uid) {
    if (['athleteId','parentId','userId'].some(key => data[key] === uid) ||
        data.familyKey === `athlete_${uid}` || data.familyKey === `parent_${uid}`) return true;
    return ['athleteIds','participantIds','eligibleAthleteIds','eligibleAthletes','targetAthleteIds','targetAthletes'].some(key =>
        Array.isArray(data[key]) && data[key].some(item => item === uid || (item && typeof item === 'object' &&
            ['id','uid','athleteId','userId'].some(field => item[field] === uid))));
}
// Account-request endpoints: require an active administrator for each action.
for (const [path, action] of [
    ['/account-deletion-inspect','inspect'],
    ['/account-deletion-execute','execute'],
    ['/account-deletion-notice','confirmNotice'],
    ['/account-deletion-external','registerExternal'],
]) {
    app.post(path, requireAdmin, async (req, res) => {
        try {
            if (process.env.ACCOUNT_DELETION_ENABLED !== 'true') {
                throw deletionError(503,'Η νέα διαδικασία διαγραφής δεν έχει ενεργοποιηθεί.');
            }
            const {makeWorkflow} = require('./account_deletion.cjs');
            const workflow = makeWorkflow({db, auth:admin.auth(),
                assertActor:(tx,uid)=>assertDeletionActor(tx,uid,['admin']),
                serverTimestamp:()=>admin.firestore.FieldValue.serverTimestamp()});
            const result = await workflow[action](req.body?.uid,req.authUser.uid,req.body?.email);
            return res.status(200).json({success:true,...result});
        } catch (error) { return sendDeletionError(res,error); }
    });
}
app.post('/delete-user', requireAdmin, async (req, res) => {
    const targetUid = req.body?.uid;
    const actorUid = req.authUser.uid;
    if (!validDocumentId(targetUid) || targetUid.length > 128 || targetUid === actorUid) {
        return res.status(400).json({success:false,error:'Μη έγκυρος χρήστης ή απόπειρα διαγραφής του δικού σας λογαριασμού.'});
    }
    try {
        await db.runTransaction(async tx => {
            await assertDeletionActor(tx, actorUid, ['admin']);
            const userRef = db.collection('users').doc(targetUid);
            const target = await tx.get(userRef);
            const targetData = target.data() || {};
            const fullName = String(targetData.fullName || `${targetData.firstName || ''} ${targetData.lastName || ''}`.trim()).trim().toLowerCase();
            const names = ['attendance','payments','income','attendance_sessions','trainings','match_availability_requests','users'];
            const snapshots = await Promise.all(names.map(name => tx.get(db.collection(name))));
            const linked = snapshots.slice(0,-1).some((snapshot,index) => snapshot.docs.some(doc => {
                const data = doc.data();
                if (containsUser(data,targetUid)) return true;
                // Older financial rows may carry a name but no identifier.
                return ['payments','income'].includes(names[index]) && fullName &&
                    [data.name,data.athleteName].some(name => typeof name === 'string' && name.trim().toLowerCase() === fullName);
            }));
            const responses = await tx.get(db.collectionGroup('responses'));
            const answered = responses.docs.some(doc => doc.ref.path.startsWith('match_availability_requests/') &&
                (doc.id === targetUid || containsUser(doc.data(),targetUid)));
            if (linked || answered) throw deletionError(409,'Ο χρήστης έχει συνδεδεμένο ιστορικό. Η οριστική διαγραφή δεν επιτρέπεται.');
            const changes = [];
            for (const doc of snapshots[snapshots.length-1].docs) {
                if (doc.id === targetUid) continue;
                const data = doc.data();
                const updates = {};
                for (const key of ['parentIds','children','linkedAthletes']) {
                    if (Array.isArray(data[key]) && data[key].includes(targetUid)) updates[key] = data[key].filter(id => id !== targetUid);
                }
                if (Object.keys(updates).length) changes.push({doc,updates});
            }
            if (changes.length > 450) throw deletionError(409,'Πάρα πολλές συνδέσεις. Απαιτείται χειροκίνητος έλεγχος.');
            for (const {doc,updates} of changes) tx.update(doc.ref,updates);
            tx.delete(userRef);
            tx.delete(db.collection('deviceTokens').doc(targetUid));
            // Remove activity in the same transaction as the account profile.
            tx.delete(db.collection('user_presence').doc(targetUid));
        });
        // Auth and Firestore cannot commit in the same transaction. A missing
        // profile prevents app access; a retry can finish an Auth deletion.
        try { await admin.auth().deleteUser(targetUid); }
        catch (error) {
            if (error.code !== 'auth/user-not-found') {
                throw deletionError(503,'Το προφίλ αφαιρέθηκε αλλά η διαγραφή Authentication δεν επιβεβαιώθηκε. Απαιτείται έλεγχος διαχειριστή.');
            }
        }
        return res.status(200).json({success:true,uid:targetUid});
    } catch (error) { return sendDeletionError(res,error); }
});

// ============================================================
// ΏθγΑ START SERVER
// ============================================================

app.listen(
    PORT,
    "0.0.0.0",
    () => {
        console.log(
            `ΏθγΑ Backend FCM v1 ╧Ε╧Β╬φ╧Θ╬╡╬╣ ╧Δ╧Ε╬┐ 0.0.0.0:${PORT}`
        );
    }
);
