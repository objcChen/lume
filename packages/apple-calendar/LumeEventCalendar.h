#import <Foundation/Foundation.h>

typedef void (^LumeCalendarResolve)(id value);
typedef void (^LumeCalendarReject)(NSString *code, NSString *message, NSError *error);

@interface LumeEventCalendar : NSObject
- (void)requestAccess:(BOOL)prompt resolver:(LumeCalendarResolve)resolve rejecter:(LumeCalendarReject)reject;
- (void)reconcile:(NSString *)owner events:(NSArray<NSDictionary *> *)events
          resolver:(LumeCalendarResolve)resolve rejecter:(LumeCalendarReject)reject;
@end
