app.controller('ConnectController', [
  '$scope', '$location', 'authService', 'dbService',
  function ($scope, $location, authService, dbService) {

    if (!authService.isLoggedIn()) { $location.path('/login'); return; }

    $scope.user               = authService.getUser();
    $scope.isLoading          = false;
    $scope.isTesting          = false;
    $scope.errorMessage       = '';
    $scope.testResult         = null;
    $scope.useConnectionString = false;
    $scope.showDbPassword     = false;

    $scope.connection = {
      host:     'localhost',
      port:     3306,
      user:     '',
      password: '',
      database: '',
      ssl:      false
    };
    $scope.connectionString = '';

    function buildPayload() {
      return $scope.useConnectionString
        ? { connectionString: $scope.connectionString }
        : {
            host:     $scope.connection.host,
            port:     $scope.connection.port,
            user:     $scope.connection.user,
            password: $scope.connection.password,
            database: $scope.connection.database || undefined,
            ssl:      $scope.connection.ssl
          };
    }

    $scope.testConnection = function () {
      $scope.errorMessage = '';
      $scope.testResult   = null;
      $scope.isTesting    = true;

      dbService.connect(buildPayload())
        .then(function (res) {
          // Store session id so it can be reused when "Connect" is clicked
          dbService.setSessionId(res.data.sessionId);
          dbService.setConnectionInfo(res.data.info);
          $scope.testResult = { success: true, message: res.data.message };
        })
        .catch(function (err) {
          $scope.errorMessage = (err.data && err.data.error) || 'Connection failed.';
          $scope.testResult   = { success: false };
        })
        .finally(function () { $scope.isTesting = false; });
    };

    $scope.connect = function () {
      $scope.errorMessage = '';
      $scope.testResult   = null;
      $scope.isLoading    = true;

      dbService.connect(buildPayload())
        .then(function (res) {
          dbService.setSessionId(res.data.sessionId);
          dbService.setConnectionInfo(res.data.info);
          $location.path('/browser');
        })
        .catch(function (err) {
          $scope.errorMessage = (err.data && err.data.error) || 'Connection failed.';
        })
        .finally(function () { $scope.isLoading = false; });
    };

    $scope.logout = function () {
      var sessionId = dbService.getSessionId();
      authService.logoutServer(sessionId)
        .finally(function () {
          authService.logout();
          dbService.clearConnectionInfo();
          $location.path('/login');
        });
    };

  }
]);
