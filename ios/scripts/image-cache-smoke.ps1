param(
    [string]$SourcePath = (Join-Path $PSScriptRoot "..\Catslibrary\Networking\CachedAsyncImage.swift")
)

$ErrorActionPreference = "Stop"
$source = Get-Content -Raw -LiteralPath $SourcePath
$loader = [regex]::Match($source, '(?s)static func loadThumbnail\b.*?(?=private static func downsample)').Value
$failures = [System.Collections.Generic.List[string]]::new()

function Require-ImageCachePattern {
    param(
        [string]$Name,
        [bool]$Condition
    )

    if (-not $Condition) {
        $failures.Add($Name)
    }
}

Require-ImageCachePattern "decoded image cache is process-wide" (
    $source -match 'NSCache<NSString,\s*UIImage>'
)

Require-ImageCachePattern "same URL requests are coalesced" (
    $source -match '(?s)actor ImageRequestCache.*?inFlight:\s*\[String:\s*Task<Data\?,\s*Never>\].*?if let task = inFlight\[key\].*?return await task\.value'
)

Require-ImageCachePattern "cache key separates URL and rendered size" (
    $source -match 'taskKey' -and
    $source -match 'targetSize\.width' -and
    $source -match 'targetSize\.height'
)

Require-ImageCachePattern "load task checks decoded cache before starting a request" (
    $loader -match '(?s)if let cached = decodedImageCache\.object\(forKey:.*?return cached.*?await self\.data\(for: url\)' -and
    $source -match '(?s)\.task\(id:.*?await ImageCache\.loadThumbnail\('
)

Require-ImageCachePattern "cancelled request cannot publish a decoded image" (
    $loader -match '(?s)await self\.data\(for: url\), !Task\.isCancelled,.*?downsample\(.*?\), !Task\.isCancelled,.*?decodedImageCache\.setObject\(' -and
    $source -match '(?s)if let img = await ImageCache\.loadThumbnail.*?guard !Task\.isCancelled, key == taskKey else \{ return \}.*?image = img'
)

Require-ImageCachePattern "reloading keeps an already displayed image" (
    $source -match '(?s)\.task\(id:.*?if loadedKey == key, image != nil \{ return \}.*?if loadedKey != nil && loadedKey != key \{.*?image = nil'
)

if ($failures.Count -gt 0) {
    Write-Error ("Image cache regression contract failed: " + ($failures -join "; "))
    exit 1
}

Write-Output "Image cache regression contract passed."
