#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(LumeClipboard, NSObject)
RCT_EXTERN_METHOD(setClipboardCredentials:(NSString *)baseUrl token:(NSString *)token owner:(NSString *)owner
                  resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(getClipboardCredentials:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(clearClipboardCredentials:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(openClipboardShortcut:(NSString *)kind resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
@end
