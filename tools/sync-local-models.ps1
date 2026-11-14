<#
.SYNOPSIS
    从指定的外部本地路径同步卫星 3D 模型 (.glb) 到当前项目的 assets/models 目录。
.PARAMETER SourceDir
    存放原始模型的根目录，默认检查本地已有的工作区路径。
#>
[CmdletBinding()]
param(
    [string]$SourceDir = "H:\Git\SatelliteDatasetStudio-v0.3.17-wpf-material-visible\SatelliteDatasetStudio-Web\assets\models"
)

$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$targetModelsRoot = Join-Path $projectRoot 'assets\models'
$indexJson = Join-Path $targetModelsRoot 'index.json'

if (-not (Test-Path -LiteralPath $indexJson)) {
    throw "未找到模型清单文件: $indexJson"
}

if (-not (Test-Path -LiteralPath $SourceDir)) {
    Write-Warning "指定源模型目录不存在: $SourceDir"
    Write-Host "请指定存在的源模型目录，例如: .\sync-local-models.ps1 -SourceDir <PathToModels>"
    exit 1
}

$catalog = Get-Content -LiteralPath $indexJson -Raw -Encoding UTF8 | ConvertFrom-Json
$synced = 0
$total = 0

foreach ($model in $catalog) {
    if ($model.selectable -eq $false) { continue }
    $total++
    $mid = $model.id
    $srcGlb = Join-Path $SourceDir "$mid\preview.glb"
    $destDir = Join-Path $targetModelsRoot $mid
    $destGlb = Join-Path $destDir 'preview.glb'

    if (Test-Path -LiteralPath $srcGlb) {
        if (-not (Test-Path -LiteralPath $destDir)) {
            New-Item -ItemType Directory -Path $destDir -Force | Out-Null
        }
        Copy-Item -LiteralPath $srcGlb -Destination $destGlb -Force
        Write-Host "已同步: $mid -> $destGlb"
        $synced++
    } else {
        Write-Warning "源目录缺少模型: $mid ($srcGlb)"
    }
}

Write-Host "`n同步完成: 成功同步 $synced / $total 个模型。" -ForegroundColor Green
