package a_orders_management.b2b_delivery_experience;

import util.RecipeTest;

import java.util.List;

public class BusinessDeliveryExperienceRecipeTest extends RecipeTest {

    protected BusinessDeliveryExperienceRecipeTest() {
        super(
                new BusinessDeliveryExperienceRecipe(),
                List.of(
                        "orders-getOrder",
                        "orders-getOrderBuyerInfo",
                        "orders-getOrderItems", 
                        "orders-getOrderAddress",
                        "orders-confirmShipment",
                        ""
                )
        );
    }
}