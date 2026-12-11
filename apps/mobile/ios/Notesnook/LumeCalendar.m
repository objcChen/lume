#import <React/RCTBridgeModule.h>
#import "../../../../packages/apple-calendar/LumeEventCalendar.h"

@interface LumeCalendar : LumeEventCalendar <RCTBridgeModule>
@end

@implementation LumeCalendar
RCT_EXPORT_MODULE()
+ (BOOL)requiresMainQueueSetup { return NO; }
RCT_EXPORT_METHOD(requestAccess:(BOOL)prompt resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject) {
  [super requestAccess:prompt resolver:resolve rejecter:reject];
}
RCT_EXPORT_METHOD(reconcile:(NSString *)owner events:(NSArray<NSDictionary *> *)events
                  resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
  [super reconcile:owner events:events resolver:resolve rejecter:reject];
}
@end
