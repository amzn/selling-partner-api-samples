package g_vendor_retail_procurement.orders;

import util.RecipeTest;
import java.util.List;

public class GetPurchaseOrdersRecipeTest extends RecipeTest {
    public GetPurchaseOrdersRecipeTest() {
        super(
            new GetPurchaseOrdersRecipe(),
            List.of("vendororders-getPurchaseOrders", "vendororders-getPurchaseOrders")
        );
    }
}
