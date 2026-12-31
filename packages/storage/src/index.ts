/**
 * matchwire object storage on S3-compatible storage (ADR-0050): Railway Buckets
 * (managed) or a self-hosted S3-compatible server, with Cloudflare R2 / AWS S3 as drop-in
 * alternatives. Env-gated on S3_BUCKET / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY
 * (+ S3_ENDPOINT for non-AWS providers). Objects are private — hand out presigned
 * URLs to authorized users only.
 */
export {
  attachmentDisposition,
  deleteFile,
  getDownloadUrl,
  getFileBytes,
  getFileText,
  isStorageConfigured,
  listFiles,
  StorageError,
  type StoredFile,
  type StoredFileList,
  uploadFile,
} from "./s3";
export { STORED_FILE_COLUMNS, type StoredFileColumn } from "./stored-file-columns";
