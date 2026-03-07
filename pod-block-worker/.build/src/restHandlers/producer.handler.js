"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var __generator = (this && this.__generator) || function (thisArg, body) {
    var _ = { label: 0, sent: function() { if (t[0] & 1) throw t[1]; return t[1]; }, trys: [], ops: [] }, f, y, t, g = Object.create((typeof Iterator === "function" ? Iterator : Object).prototype);
    return g.next = verb(0), g["throw"] = verb(1), g["return"] = verb(2), typeof Symbol === "function" && (g[Symbol.iterator] = function() { return this; }), g;
    function verb(n) { return function (v) { return step([n, v]); }; }
    function step(op) {
        if (f) throw new TypeError("Generator is already executing.");
        while (g && (g = 0, op[0] && (_ = 0)), _) try {
            if (f = 1, y && (t = op[0] & 2 ? y["return"] : op[0] ? y["throw"] || ((t = y["return"]) && t.call(y), 0) : y.next) && !(t = t.call(y, op[1])).done) return t;
            if (y = 0, t) op = [op[0] & 2, t.value];
            switch (op[0]) {
                case 0: case 1: t = op; break;
                case 4: _.label++; return { value: op[1], done: false };
                case 5: _.label++; y = op[1]; op = [0]; continue;
                case 7: op = _.ops.pop(); _.trys.pop(); continue;
                default:
                    if (!(t = _.trys, t = t.length > 0 && t[t.length - 1]) && (op[0] === 6 || op[0] === 2)) { _ = 0; continue; }
                    if (op[0] === 3 && (!t || (op[1] > t[0] && op[1] < t[3]))) { _.label = op[1]; break; }
                    if (op[0] === 6 && _.label < t[1]) { _.label = t[1]; t = op; break; }
                    if (t && _.label < t[2]) { _.label = t[2]; _.ops.push(op); break; }
                    if (t[2]) _.ops.pop();
                    _.trys.pop(); continue;
            }
            op = body.call(thisArg, _);
        } catch (e) { op = [6, e]; y = 0; } finally { f = t = 0; }
        if (op[0] & 5) throw op[1]; return { value: op[0] ? op[1] : void 0, done: true };
    }
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.ProducerHandler = void 0;
var client_sqs_1 = require("@aws-sdk/client-sqs");
var podcastPublish_handler_1 = require("../transactionHandlers/podcastPublish.handler");
var sqs = new client_sqs_1.SQSClient();
var transactionHandlers = [
    podcastPublish_handler_1.PodcastPublishHandler
];
exports.ProducerHandler = {
    path: '/produce',
    method: "POST",
    handle: function (queryParams, requestBody) { return __awaiter(void 0, void 0, void 0, function () {
        var body_1, handler, result, error_1;
        return __generator(this, function (_a) {
            switch (_a.label) {
                case 0:
                    _a.trys.push([0, 2, , 3]);
                    body_1 = requestBody;
                    if (!body_1 || !body_1.eventType || !body_1.eventBody) {
                        return [2, {
                                statusCode: 400,
                                body: JSON.stringify({ message: "Invalid request body. Expected eventType and eventBody." })
                            }];
                    }
                    handler = transactionHandlers.find(function (h) { return h.eventType === body_1.eventType; });
                    if (!handler) {
                        return [2, {
                                statusCode: 400,
                                body: JSON.stringify({ message: "Unsupported eventType: ".concat(body_1.eventType) })
                            }];
                    }
                    result = handler.eventSchema.safeParse(body_1.eventBody);
                    if (!result.success) {
                        return [2, {
                                statusCode: 400,
                                body: JSON.stringify({
                                    message: "Invalid eventBody",
                                    errors: result.error.issues
                                })
                            }];
                    }
                    return [4, sqs.send(new client_sqs_1.SendMessageCommand({
                            QueueUrl: process.env.QUEUE_URL,
                            MessageBody: JSON.stringify(result.data),
                            MessageAttributes: {
                                eventType: {
                                    StringValue: body_1.eventType,
                                    DataType: "String",
                                },
                            },
                        }))];
                case 1:
                    _a.sent();
                    return [2, {
                            statusCode: 200,
                            body: JSON.stringify({ message: "Message accepted!" })
                        }];
                case 2:
                    error_1 = _a.sent();
                    console.error("Error in ProducerHandler:", error_1);
                    return [2, {
                            statusCode: 500,
                            body: JSON.stringify({ message: "Internal Server Error" })
                        }];
                case 3: return [2];
            }
        });
    }); }
};
//# sourceMappingURL=producer.handler.js.map