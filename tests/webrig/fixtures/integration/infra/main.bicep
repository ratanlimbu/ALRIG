param location string = resourceGroup().location

resource plan 'Microsoft.Web/serverfarms@2023-01-01' = {
  name: 'fabrikam-sync-plan'
  location: location
  sku: { name: 'B1' }
}
