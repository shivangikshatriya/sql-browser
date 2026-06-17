app.controller('LoginController', [
  '$scope', '$location', 'authService', 'dbService',
  function ($scope, $location, authService, dbService) {

    // Redirect if already authenticated
    if (authService.isLoggedIn()) {
      $location.path(dbService.getConnectionInfo() ? '/browser' : '/connect');
      return;
    }

    $scope.credentials  = { username: '', password: '' };
    $scope.isLoading    = false;
    $scope.errorMessage = '';
    $scope.showPassword = false;

    $scope.login = function () {
      $scope.errorMessage = '';

      if (!$scope.credentials.username || !$scope.credentials.password) {
        $scope.errorMessage = 'Please enter your email and password.';
        return;
      }

      $scope.isLoading = true;

      authService.login($scope.credentials.username, $scope.credentials.password)
        .then(function (res) {
          authService.setToken(res.data.token);
          authService.setUser(res.data.user);
          $location.path('/connect');
        })
        .catch(function (err) {
          $scope.errorMessage = (err.data && err.data.error)
            ? err.data.error
            : 'Login failed. Please try again.';
        })
        .finally(function () {
          $scope.isLoading = false;
        });
    };

  }
]);
