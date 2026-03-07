"use strict";
var __assign = (this && this.__assign) || function () {
    __assign = Object.assign || function(t) {
        for (var s, i = 1, n = arguments.length; i < n; i++) {
            s = arguments[i];
            for (var p in s) if (Object.prototype.hasOwnProperty.call(s, p))
                t[p] = s[p];
        }
        return t;
    };
    return __assign.apply(this, arguments);
};
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.PodcastPublishHandler = void 0;
var episode_1 = require("../types/episode");
var transactionHandler_1 = require("../utils/transactionHandler");
var dynamoDBHandler_1 = require("../utils/dynamoDBHandler");
var client_s3_1 = require("@aws-sdk/client-s3");
var nodejs_whisper_1 = require("nodejs-whisper");
var fs = __importStar(require("fs"));
var path = __importStar(require("path"));
var axios_1 = __importDefault(require("axios"));
var fluent_ffmpeg_1 = __importDefault(require("fluent-ffmpeg"));
var s3Client = new client_s3_1.S3Client({});
var episodeDb = new dynamoDBHandler_1.DynamoDBHandler(episode_1.Episode, "PodBlock-Episode");
exports.PodcastPublishHandler = {
    eventType: "Podcast:Published",
    eventSchema: episode_1.Episode,
    handle: function (record) { return __awaiter(void 0, void 0, void 0, function () {
        var episodeData, episodeId, tempMp3Path_1, tempWavPath_1, response, writer_1, transcriptionPath, transcriptionText, s3KeyPrefix, updatedEpisode, error_1, dbError_1;
        return __generator(this, function (_a) {
            switch (_a.label) {
                case 0:
                    episodeData = JSON.parse(record.body);
                    episodeId = episodeData.episode_guid;
                    _a.label = 1;
                case 1:
                    _a.trys.push([1, 10, , 15]);
                    return [4, episodeDb.write(__assign(__assign({}, episodeData), { extraction_status: transactionHandler_1.transactionStatus.Pending }))];
                case 2:
                    _a.sent();
                    tempMp3Path_1 = path.join("/tmp", "".concat(episodeId, ".mp3"));
                    tempWavPath_1 = path.join("/tmp", "".concat(episodeId, ".wav"));
                    return [4, (0, axios_1.default)({
                            method: 'get',
                            url: episodeData.mp3_rss_link,
                            responseType: 'stream'
                        })];
                case 3:
                    response = _a.sent();
                    writer_1 = fs.createWriteStream(tempMp3Path_1);
                    response.data.pipe(writer_1);
                    return [4, new Promise(function (resolve, reject) {
                            writer_1.on('finish', resolve);
                            writer_1.on('error', reject);
                        })];
                case 4:
                    _a.sent();
                    return [4, new Promise(function (resolve, reject) {
                            (0, fluent_ffmpeg_1.default)(tempMp3Path_1)
                                .toFormat('wav')
                                .audioChannels(1)
                                .audioFrequency(16000)
                                .audioCodec('pcm_s16le')
                                .on('error', reject)
                                .on('end', resolve)
                                .save(tempWavPath_1);
                        })];
                case 5:
                    _a.sent();
                    return [4, (0, nodejs_whisper_1.nodewhisper)(tempWavPath_1, {
                            modelName: "base.en",
                            removeWavFileAfterTranscription: true,
                            whisperOptions: {
                                outputInJson: true
                            }
                        })];
                case 6:
                    transcriptionPath = _a.sent();
                    transcriptionText = fs.readFileSync(transcriptionPath, 'utf-8');
                    s3KeyPrefix = "".concat(episodeData.podcast_id, "/").concat(episodeId);
                    return [4, s3Client.send(new client_s3_1.PutObjectCommand({
                            Bucket: "transcriptions",
                            Key: "".concat(s3KeyPrefix, "/transcription.txt"),
                            Body: transcriptionText
                        }))];
                case 7:
                    _a.sent();
                    return [4, s3Client.send(new client_s3_1.PutObjectCommand({
                            Bucket: "transcriptions",
                            Key: "".concat(s3KeyPrefix, "/audio.mp3"),
                            Body: fs.readFileSync(tempMp3Path_1)
                        }))];
                case 8:
                    _a.sent();
                    updatedEpisode = __assign(__assign({}, episodeData), { extraction_status: transactionHandler_1.transactionStatus.Pending, path_to_s3: s3KeyPrefix });
                    return [4, episodeDb.write(updatedEpisode)];
                case 9:
                    _a.sent();
                    if (fs.existsSync(tempMp3Path_1))
                        fs.unlinkSync(tempMp3Path_1);
                    if (fs.existsSync(tempWavPath_1))
                        fs.unlinkSync(tempWavPath_1);
                    if (fs.existsSync(transcriptionPath))
                        fs.unlinkSync(transcriptionPath);
                    return [2, { id: episodeId, status: transactionHandler_1.transactionStatus.Succeess }];
                case 10:
                    error_1 = _a.sent();
                    console.error("Error in PodcastPublishHandler:", error_1);
                    _a.label = 11;
                case 11:
                    _a.trys.push([11, 13, , 14]);
                    return [4, episodeDb.write(__assign(__assign({}, episodeData), { extraction_status: transactionHandler_1.transactionStatus.Error }))];
                case 12:
                    _a.sent();
                    return [3, 14];
                case 13:
                    dbError_1 = _a.sent();
                    console.error("Failed to update error status in DynamoDB:", dbError_1);
                    return [3, 14];
                case 14: return [2, { id: episodeId, status: transactionHandler_1.transactionStatus.Error }];
                case 15: return [2];
            }
        });
    }); }
};
//# sourceMappingURL=podcastPublish.handler.js.map