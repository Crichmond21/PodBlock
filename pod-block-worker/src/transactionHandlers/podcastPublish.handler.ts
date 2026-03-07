import { SQSRecord } from "aws-lambda"
import { Episode } from "../types/episode"
import { sqsHandler, transactionStatus } from "../utils/transactionHandler"
import { DynamoDBHandler } from "../utils/dynamoDBHandler"
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3"
import { nodewhisper } from "nodejs-whisper"
import * as fs from "fs"
import * as path from "path"
import axios from "axios"
import ffmpeg from "fluent-ffmpeg"

const s3Client = new S3Client({});
const episodeDb = new DynamoDBHandler(Episode, "PodBlock-Episode");

export const PodcastPublishHandler: sqsHandler = {
    eventType: "Podcast:Published",
    eventSchema: Episode,
    handle: async (record: SQSRecord) => {
        const episodeData = JSON.parse(record.body);
        const episodeId = episodeData.episode_guid;

        try {
            // Create a dynamoDB handler and publish the record for the episode
            await episodeDb.write({
                ...episodeData,
                extraction_status: transactionStatus.Pending
            });

            // Download audio to the /tmp dir
            const tempMp3Path = path.join("/tmp", `${episodeId}.mp3`);
            const tempWavPath = path.join("/tmp", `${episodeId}.wav`);
            
            const response = await axios({
                method: 'get',
                url: episodeData.mp3_rss_link,
                responseType: 'stream'
            });

            const writer = fs.createWriteStream(tempMp3Path);
            response.data.pipe(writer);

            await new Promise((resolve, reject) => {
                writer.on('finish', resolve);
                writer.on('error', reject);
            });

            // Convert mp3 to wav (16kHz, mono, pcm_s16le) for whisper
            await new Promise((resolve, reject) => {
                ffmpeg(tempMp3Path)
                    .toFormat('wav')
                    .audioChannels(1)
                    .audioFrequency(16000)
                    .audioCodec('pcm_s16le')
                    .on('error', reject)
                    .on('end', resolve)
                    .save(tempWavPath);
            });

            // Start the speach to text translation using nodejs-whisper
            const transcriptionPath = await nodewhisper(tempWavPath, {
                modelName: "base.en",
                removeWavFileAfterTranscription: true,
                whisperOptions: {
                    outputInJson: true
                }
            });

            const transcriptionText = fs.readFileSync(transcriptionPath, 'utf-8');

            // Once complete publish the audio and the transcription to an S3 bucket under a directory for the podcast/episode
            const s3KeyPrefix = `${episodeData.podcast_id}/${episodeId}`;
            
            // Upload Transcription
            await s3Client.send(new PutObjectCommand({
                Bucket: "transcriptions",
                Key: `${s3KeyPrefix}/transcription.txt`,
                Body: transcriptionText
            }));

            // Upload Audio (Original MP3)
            await s3Client.send(new PutObjectCommand({
                Bucket: "transcriptions",
                Key: `${s3KeyPrefix}/audio.mp3`,
                Body: fs.readFileSync(tempMp3Path)
            }));

            // Update status to success
            const updatedEpisode = {
                ...episodeData,
                // Still pending until Ad interval extraction runs
                extraction_status: transactionStatus.Pending,
                path_to_s3: s3KeyPrefix
            };
            await episodeDb.write(updatedEpisode);

            // Cleanup /tmp
            if (fs.existsSync(tempMp3Path)) fs.unlinkSync(tempMp3Path);
            if (fs.existsSync(tempWavPath)) fs.unlinkSync(tempWavPath);
            if (fs.existsSync(transcriptionPath)) fs.unlinkSync(transcriptionPath);

            return { id: episodeId, status: transactionStatus.Succeess };
        } catch (error) {
            console.error("Error in PodcastPublishHandler:", error);
            
            // If there is a failure update the episode status on dynamo
            try {
                await episodeDb.write({
                    ...episodeData,
                    extraction_status: transactionStatus.Error
                });
            } catch (dbError) {
                console.error("Failed to update error status in DynamoDB:", dbError);
            }

            return { id: episodeId, status: transactionStatus.Error };
        }
    }
}