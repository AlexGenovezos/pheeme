// Exercise the real permission bridge with a fake notification center. No OS
// permissions, notifications or preferences are changed by this test.
#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#import <objc/runtime.h>
#include <assert.h>

void pheeme_notifications_init(void (*)(const char *), void (*)(const char *), void (*)(void));
void pheeme_notifications_permission(bool, void *, void (*)(void *, int32_t));

@interface TestSettings : NSObject
@property UNAuthorizationStatus authorizationStatus;
@property UNNotificationSetting badgeSetting;
@end
@implementation TestSettings
@end

@interface TestCenter : NSObject
@property(strong) TestSettings *settings;
@property(weak) id delegate;
@property NSUInteger requests;
@property BOOL fail;
@end
@implementation TestCenter
- (void)setNotificationCategories:(NSSet *)categories {}
- (void)getNotificationSettingsWithCompletionHandler:(void (^)(UNNotificationSettings *))completion {
    completion((UNNotificationSettings *)self.settings);
}
- (void)requestAuthorizationWithOptions:(UNAuthorizationOptions)options
                     completionHandler:(void (^)(BOOL, NSError *))completion {
    assert(options == (UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge));
    self.requests++;
    completion(!self.fail, self.fail ? [NSError errorWithDomain:@"test" code:1 userInfo:nil] : nil);
}
@end

static TestCenter *center;
static NSBundle *mainBundle;
static IMP originalBundleIdentifier;
static id bundleIdentifier(id self, SEL selector) {
    return self == mainBundle ? @"app.pheeme.notifications-test" :
        ((id (*)(id, SEL))originalBundleIdentifier)(self, selector);
}
static id currentCenter(id self, SEL selector) { return center; }
static int readyCount;
static void ready(void) { readyCount++; }
static void clicked(const char *target) {}
static void completed(void *context, int32_t status) { *(int32_t *)context = status; }

static void reset(UNAuthorizationStatus status, UNNotificationSetting badge) {
    center = [TestCenter new];
    center.settings = [TestSettings new];
    center.settings.authorizationStatus = status;
    center.settings.badgeSetting = badge;
    readyCount = 0;
}

int main(void) {
    @autoreleasepool {
        mainBundle = [NSBundle mainBundle];
        originalBundleIdentifier = method_setImplementation(
            class_getInstanceMethod([NSBundle class], @selector(bundleIdentifier)), (IMP)bundleIdentifier);
        method_setImplementation(class_getClassMethod([UNUserNotificationCenter class],
            @selector(currentNotificationCenter)), (IMP)currentCenter);
        reset(UNAuthorizationStatusDenied, UNNotificationSettingDisabled);
        pheeme_notifications_init(clicked, clicked, ready);

        // Read-only checks never request authorization, even on an older install.
        for (int status = UNAuthorizationStatusNotDetermined; status <= UNAuthorizationStatusProvisional; status++) {
            reset(status, UNNotificationSettingNotSupported);
            int32_t result = -99;
            pheeme_notifications_permission(false, &result, completed);
            assert(result == status && center.requests == 0);
        }
        // First-time grants and older authorized installs include badges and refresh
        // the count immediately. Already-registered OS choices require no new request.
        for (int status = UNAuthorizationStatusNotDetermined; status <= UNAuthorizationStatusProvisional; status++) {
            for (int badge = UNNotificationSettingNotSupported; badge <= UNNotificationSettingEnabled; badge++) {
                reset(status, badge);
                int32_t result = -99;
                pheeme_notifications_permission(true, &result, completed);
                BOOL requested = status == UNAuthorizationStatusNotDetermined ||
                    (status == UNAuthorizationStatusAuthorized && badge == UNNotificationSettingNotSupported);
                assert(result == (requested ? UNAuthorizationStatusAuthorized : status));
                assert(center.requests == requested && readyCount == requested);
            }
        }
        // On upgrade, only an authorized app with an unregistered badge option migrates.
        for (int status = UNAuthorizationStatusNotDetermined; status <= UNAuthorizationStatusProvisional; status++) {
            for (int badge = UNNotificationSettingNotSupported; badge <= UNNotificationSettingEnabled; badge++) {
                reset(status, badge);
                pheeme_notifications_init(clicked, clicked, ready);
                BOOL migrated = status == UNAuthorizationStatusAuthorized && badge == UNNotificationSettingNotSupported;
                assert(center.requests == migrated && readyCount == migrated);
            }
        }
        // A failed registration must not claim that the badge is ready.
        reset(UNAuthorizationStatusAuthorized, UNNotificationSettingNotSupported);
        center.fail = YES;
        pheeme_notifications_init(clicked, clicked, ready);
        assert(center.requests == 1 && readyCount == 0);
        int32_t result = -99;
        pheeme_notifications_permission(true, &result, completed);
        assert(result == -1);
        puts("macOS notification permission checks passed");
    }
}
