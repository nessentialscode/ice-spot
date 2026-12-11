param(
  [switch]$Setup,
  [datetime]$Month = (Get-Date),
  [ValidateRange(1,120)][int]$Months = 1
)
$ErrorActionPreference = 'Stop'
$config = Join-Path $env:LOCALAPPDATA 'IceSpot-Tally.xml'
if ($Setup) {
  $site = (Read-Host 'Ice Spot HTTPS website origin').TrimEnd('/')
  if ($site -notmatch '^https://[a-zA-Z0-9.-]+$|^http://localhost:\d+$') { throw 'Enter an HTTPS origin or http://localhost:3000' }
  $company = (Read-Host 'Exact company name in TallyPrime').Trim()
  if (!$company) { throw 'Company required' }
  $token = Read-Host 'Ice Spot connector token' -AsSecureString
  if ($token.Length -lt 32) { throw 'Token too short' }
  [pscustomobject]@{Site=$site;Company=$company;Token=$token} | Export-Clixml -LiteralPath $config
  return
}
$settings = Import-Clixml -LiteralPath $config
$escaped = [Security.SecurityElement]::Escape($settings.Company)
$secret = [Net.NetworkCredential]::new('', $settings.Token).Password
function Field($node, $tag) {
  $item = $node.SelectSingleNode($tag)
  if ($null -eq $item) { return '' }
  return $item.InnerText.Trim()
}
function Paise([string]$value) {
  if ($value -notmatch '^-?(\d+|\d{1,3}(,\d{2})*,\d{3}|[0-9]{1,3}(,\d{3})+)(\.\d{1,2})?( (Dr|Cr))?$') { throw "Unsupported INR amount: $value" }
  $n = [decimal]::Parse(($value -replace ',| (Dr|Cr)$',''), [Globalization.CultureInfo]::InvariantCulture)
  if ($value -match ' Dr$') { $n = -[math]::Abs($n) }
  return [long]($n * 100)
}
function Collection($kind, $fields) {
  $methods = ($fields.Split(',') | ForEach-Object { "<NATIVEMETHOD>$_</NATIVEMETHOD>" }) -join ''
  $extra = ''
  if ($kind -eq 'Ledger') {
    $extra = '<COMPUTE>IceOpening : if $$IsEmpty:$OpeningBalance then "0" else $$String:$OpeningBalance</COMPUTE><COMPUTE>IceClosing : if $$IsEmpty:$ClosingBalance then "0" else $$String:$ClosingBalance</COMPUTE>'
  }
  $xml = @"
<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>IceSpot$kind</ID></HEADER>
<BODY><DESC><STATICVARIABLES><SVCURRENTCOMPANY>$escaped</SVCURRENTCOMPANY>
<SVFROMDATE TYPE="Date">$from</SVFROMDATE><SVTODATE TYPE="Date">$to</SVTODATE>
<SVEXPORTFORMAT>`$`$SysName:XML</SVEXPORTFORMAT></STATICVARIABLES>
<TDL><TDLMESSAGE><COLLECTION NAME="IceSpot$kind" ISMODIFY="No">
<TYPE>$kind</TYPE>$methods$extra<COMPUTE>IceSpotCompany : ##SVCurrentCompany</COMPUTE>
</COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>
"@
  $response = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:9000/' -Method Post -MaximumRedirection 0 -TimeoutSec 90 -ContentType 'text/xml; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($xml))
  $body = [Text.Encoding]::UTF8.GetString($response.RawContentStream.ToArray()).TrimStart([char]0xfeff)
  if ($body -match '<!DOCTYPE') { throw 'Unexpected Tally response' }
  [xml]$doc = $body -replace '&#0*4;', ''
  $root = $doc.SelectSingleNode('/ENVELOPE/BODY/DATA/COLLECTION')
  if (!$root -or $doc.SelectSingleNode('//LINEERROR|/ENVELOPE/HEADER/STATUS[text()="0"]')) { throw "Tally rejected $kind export. Check company and permissions." }
  foreach ($row in $root.SelectNodes($kind.ToUpperInvariant())) {
    if ((Field $row 'ICESPOTCOMPANY') -cne $settings.Company) { throw 'Company mismatch' }
    $row
  }
}
$start = $Month.Date.AddDays(1 - $Month.Day)
for ($i = 0; $i -lt $Months; $i++) {
  $first = $start.AddMonths(-$i)
  $last = $first.AddMonths(1).AddDays(-1)
  if ($last -gt (Get-Date).Date) { $last = (Get-Date).Date }
  if ($first -gt $last) { throw 'Future month' }
  $from = $first.ToString('yyyyMMdd')
  # Tally Educational Mode can ignore a report end date it does not accept.
  # Request through the next month's first day, then enforce this snapshot's window.
  $to = $first.AddMonths(1).ToString('yyyyMMdd')
  $balanceThrough = $first
  $vouchers = @(foreach ($v in (Collection 'Voucher' 'GUID,Date,VoucherNumber,VoucherTypeName,Narration,IsCancelled,IsOptional,AllLedgerEntries.*')) {
    if ((Field $v 'ISCANCELLED') -eq 'Yes' -or (Field $v 'ISOPTIONAL') -eq 'Yes') { continue }
    $date = [datetime]::ParseExact((Field $v 'DATE'),'yyyyMMdd',[Globalization.CultureInfo]::InvariantCulture)
    if ($date -lt $first -or $date -gt $last) { continue }
    if ($date -gt $balanceThrough) { $balanceThrough = $date }
    $lines = $v.SelectNodes('ALLLEDGERENTRIES.LIST')
    if (!$lines.Count) { $lines = $v.SelectNodes('LEDGERENTRIES.LIST') }
    if (!$lines.Count) { throw 'Missing accounting postings. Check voucher export settings.' }
    $entries = @(foreach ($line in $lines) {
      @{name=(Field $line 'LEDGERNAME');amount=(Paise (Field $line 'AMOUNT'))}
    })
    @{id=(Field $v 'GUID');date=$date.ToString('yyyy-MM-dd');number=(Field $v 'VOUCHERNUMBER');type=(Field $v 'VOUCHERTYPENAME');narration=(Field $v 'NARRATION');entries=$entries}
  })
  # With no later postings in this month, balances as of its last posting
  # are the month-end balances. Use a date Tally has already accepted.
  $to = $balanceThrough.ToString('yyyyMMdd')
  $ledgers = @(foreach ($l in (Collection 'Ledger' 'Name,Parent,OpeningBalance,ClosingBalance')) {
    $name = $l.GetAttribute('NAME')
    if (!$name) { $name = Field $l 'NAME' }
    $opening = Field $l 'OPENINGBALANCE'
    $closing = Field $l 'CLOSINGBALANCE'
    if (!$opening) { $opening = Field $l 'ICEOPENING' }
    if (!$closing) { $closing = Field $l 'ICECLOSING' }
    @{name=$name;group=(Field $l 'PARENT');opening=(Paise $opening);closing=(Paise $closing)}
  })
  if (!$ledgers.Count) { throw 'No ledgers returned' }
  $to = $last.ToString('yyyyMMdd')
  $payload = @{company=$settings.Company;period=$first.ToString('yyyy-MM-dd');through_date=$last.ToString('yyyy-MM-dd');ledgers=$ledgers;vouchers=$vouchers} | ConvertTo-Json -Depth 8 -Compress
  Write-Output "Syncing $from to $to"
  Invoke-RestMethod -Uri ($settings.Site + '/api/tally') -Method Post -MaximumRedirection 0 -TimeoutSec 90 -ContentType 'application/json; charset=utf-8' -Headers @{Authorization="Bearer $secret"} -Body ([Text.Encoding]::UTF8.GetBytes($payload))
}
