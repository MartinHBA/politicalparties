targetScope = 'resourceGroup'

param location string = resourceGroup().location
param productionAppName string = 'politicalparties'
param developmentAppName string = 'politicalpartiesdev'
param storageName string = 'polpolls${uniqueString(resourceGroup().id)}'

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    defaultToOAuthAuthentication: true
  }
}

resource blobs 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    isVersioningEnabled: true
    deleteRetentionPolicy: { enabled: true, days: 7 }
    containerDeleteRetentionPolicy: { enabled: true, days: 7 }
  }
}

resource production 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobs
  name: 'production'
  properties: { publicAccess: 'None' }
}
resource development 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobs
  name: 'development'
  properties: { publicAccess: 'None' }
}

resource productionApp 'Microsoft.Web/sites@2023-12-01' existing = { name: productionAppName }
resource developmentApp 'Microsoft.Web/sites@2023-12-01' existing = { name: developmentAppName }
var blobContributor = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')

resource productionRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(production.id, productionApp.id, blobContributor)
  scope: production
  properties: {
    roleDefinitionId: blobContributor
    principalId: productionApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}
resource developmentRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(development.id, developmentApp.id, blobContributor)
  scope: development
  properties: {
    roleDefinitionId: blobContributor
    principalId: developmentApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

// Access tokens, codes and login sessions expire in the application immediately.
// Storage lifecycle additionally removes old credentials, including prior blob versions.
resource lifecycle 'Microsoft.Storage/storageAccounts/managementPolicies@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    policy: {
      rules: [
        {
          name: 'expired-oauth-state'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: {
              blobTypes: [ 'blockBlob' ]
              prefixMatch: [
                'production/oauth/access/'
                'production/oauth/codes/'
                'production/oauth/login/'
                'production/oauth/limits/'
                'development/oauth/access/'
                'development/oauth/codes/'
                'development/oauth/login/'
                'development/oauth/limits/'
              ]
            }
            actions: {
              baseBlob: { delete: { daysAfterModificationGreaterThan: 2 } }
              version: { delete: { daysAfterCreationGreaterThan: 2 } }
            }
          }
        }
        {
          name: 'expired-refresh-tokens'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: {
              blobTypes: [ 'blockBlob' ]
              prefixMatch: [ 'production/oauth/refresh/', 'development/oauth/refresh/' ]
            }
            actions: {
              baseBlob: { delete: { daysAfterModificationGreaterThan: 35 } }
              version: { delete: { daysAfterCreationGreaterThan: 35 } }
            }
          }
        }
      ]
    }
  }
}

output blobServiceUrl string = storage.properties.primaryEndpoints.blob
output productionContainer string = production.name
output developmentContainer string = development.name
output storageAccountName string = storage.name
