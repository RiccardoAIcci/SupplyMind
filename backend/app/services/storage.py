import logging
from pathlib import Path

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from app.core.config import get_settings

logger = logging.getLogger(__name__)
ReportExportAsset = tuple[str, str | None, str | None]


def configured() -> bool:
    settings = get_settings()
    return bool(
        settings.s3_endpoint
        and settings.s3_bucket
        and settings.s3_access_key
        and settings.s3_secret_key
    )


def _s3_client():
    settings = get_settings()
    return boto3.client(
        "s3",
        endpoint_url=settings.s3_endpoint,
        aws_access_key_id=settings.s3_access_key,
        aws_secret_access_key=settings.s3_secret_key,
        region_name="us-east-1",
        config=Config(connect_timeout=3, read_timeout=15, retries={"total_max_attempts": 2}),
    )


def _not_found(exc: ClientError) -> bool:
    return exc.response.get("Error", {}).get("Code") in {"404", "NotFound", "NoSuchKey", "NoSuchBucket"}


def put_file(local_path: str, object_key: str) -> None:
    settings = get_settings()
    if not configured():
        return
    client = _s3_client()
    try:
        client.head_bucket(Bucket=settings.s3_bucket)
    except ClientError as exc:
        if not _not_found(exc):
            raise
        client.create_bucket(Bucket=settings.s3_bucket)
    client.upload_file(
        local_path, settings.s3_bucket, object_key, ExtraArgs={"ContentType": "application/pdf"}
    )


def get_file(object_key: str) -> bytes:
    settings = get_settings()
    if not configured():
        path = Path(object_key)
        if not path.is_file():
            raise FileNotFoundError(object_key)
        return path.read_bytes()
    body = _s3_client().get_object(Bucket=settings.s3_bucket, Key=object_key)["Body"]
    try:
        return body.read()
    finally:
        body.close()


def object_exists(object_key: str) -> bool:
    """Return whether a previously exported object is still retrievable."""
    settings = get_settings()
    if not configured():
        return Path(object_key).is_file()
    client = _s3_client()
    try:
        client.head_object(Bucket=settings.s3_bucket, Key=object_key)
    except ClientError as exc:
        if _not_found(exc):
            return False
        raise
    return True


def export_asset_available(
    storage_backend: str, file_path: str | None, object_key: str | None
) -> bool:
    if storage_backend == "s3":
        if not object_key:
            return False
        if not configured():
            raise RuntimeError("Object storage is not configured")
        return object_exists(object_key)
    return bool(file_path and Path(file_path).is_file())


def delete_report_export_assets(assets: list[ReportExportAsset]) -> None:
    """Clean up persisted export artifacts after the database transaction commits."""
    for storage_backend, file_path, object_key in assets:
        try:
            settings = get_settings()
            if storage_backend == "s3" and object_key:
                if not configured():
                    raise RuntimeError("Object storage is not configured")
                _s3_client().delete_object(Bucket=settings.s3_bucket, Key=object_key)
            elif storage_backend == "local" and file_path:
                path = Path(file_path)
                root = Path(settings.report_directory).resolve()
                resolved = path.resolve()
                if resolved != root and resolved.is_relative_to(root):
                    path.unlink(missing_ok=True)
        except Exception as exc:
            logger.warning("Could not delete %s report export (%s)", storage_backend, type(exc).__name__)
