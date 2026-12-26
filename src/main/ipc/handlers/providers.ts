import { IpcChannel } from '@shared/IpcChannel'

import type { DomainHandlers, IpcServices } from './types'

type ProviderChannel =
  | IpcChannel.Providers_GetLibrary
  | IpcChannel.Providers_SaveLibrary
  | IpcChannel.Providers_DiscoverModels
  | IpcChannel.Providers_SyncModels
  | IpcChannel.Providers_AddModel
  | IpcChannel.Providers_TestModel

function createProviderHandlers({
  models
}: Pick<IpcServices, 'models'>): DomainHandlers<ProviderChannel> {
  return {
    [IpcChannel.Providers_GetLibrary]: () => models.getLibrary(),
    [IpcChannel.Providers_SaveLibrary]: (library) => models.saveLibrary(library),
    [IpcChannel.Providers_DiscoverModels]: (configuration) => models.discoverModels(configuration),
    [IpcChannel.Providers_SyncModels]: (request) => models.syncModels(request),
    [IpcChannel.Providers_AddModel]: (request) => models.addModel(request),
    [IpcChannel.Providers_TestModel]: (request) => models.testModel(request)
  }
}

export { createProviderHandlers }
